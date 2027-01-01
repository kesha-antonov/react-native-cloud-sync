#import "RNCloudSync.h"

#if __has_include(<react_native_cloud_sync/react_native_cloud_sync-Swift.h>)
#import <react_native_cloud_sync/react_native_cloud_sync-Swift.h>
#else
#import "react_native_cloud_sync-Swift.h"
#endif

@implementation RNCloudSync {
    // Events that fired before JS listened for them.
    NSMutableArray<NSDictionary *> *_pendingEvents;
    // The names of the events JS has listened for, now or before. One that
    // fires while nobody listens any more is dropped in JS rather than buffered
    // here - buffering it replayed arbitrarily old changes to whoever
    // subscribed next.
    NSMutableSet<NSString *> *_listenedEvents;
}

// Hard ceiling on buffered events. Coalescing below keeps the buffer small in
// practice; this is the backstop so it can never grow without limit.
static const NSUInteger kMaxPendingEvents = 64;

// Called unconditionally. Even on the New Architecture the module must remain
// reachable through NativeModules so NativeEventEmitter interop keeps working.
RCT_EXPORT_MODULE(RNCloudSync)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (instancetype)init
{
#ifdef RCT_NEW_ARCH_ENABLED
    self = [super init];
#else
    // Without the listener count RCTEventEmitter keeps, and so without its
    // `startObserving`: `eventsReady:` says when to send, on both architectures.
    self = [super initWithDisabledObservation];
#endif
    if (self) {
        _pendingEvents = [NSMutableArray new];
        _listenedEvents = [NSMutableSet new];

        __weak RNCloudSync *weakSelf = self;
        [CloudSyncImpl.shared attach:(__bridge void *)self
                                emit:^(NSString *name, NSDictionary *payload) {
            [weakSelf safeEmitEvent:name value:payload];
        }];
    }
    return self;
}

// React Native calls this on both architectures before it takes down what
// events are sent through. An event sent after that asserts on the legacy
// bridge, and on the New Architecture up to at least 0.83 it calls into a freed
// module: the callback codegen generates there does not keep it alive.
- (void)invalidate
{
    [CloudSyncImpl.shared detach:(__bridge void *)self];
    @synchronized(self) {
        // Nil, so that an event already on its way ends here.
        _pendingEvents = nil;
        _listenedEvents = nil;
    }
#ifndef RCT_NEW_ARCH_ENABLED
    [super invalidate];
#endif
}

- (void)dealloc
{
    // Does nothing once another instance is wired up. Across a reload the
    // replacement module attaches before this dealloc runs, and clearing its
    // callback here would silence every event until the next reload.
    [CloudSyncImpl.shared detach:(__bridge void *)self];
}

#pragma mark - Arguments

// Swift takes these arguments as `String` and `[String]`, and anything else
// raises or traps on its way there, where nothing can catch it: one wrong
// argument from JS ended the app. Anything can arrive, too. A TurboModule hands
// a number or an object to an `NSString *` argument as it is, and so does a
// release build on the legacy bridge.
static BOOL RNCloudSyncIsString(id value)
{
    return [value isKindOfClass:[NSString class]];
}

static BOOL RNCloudSyncIsStringArray(id value)
{
    if (![value isKindOfClass:[NSArray class]]) return NO;
    for (id item in (NSArray *)value) {
        if (!RNCloudSyncIsString(item)) return NO;
    }
    return YES;
}

// Each of these rejects the call and returns from the method it stands in when
// the argument is not what Swift declares.
#define RNCS_REQUIRE(condition, message) \
    if (!(condition)) { \
        reject(CloudSyncErrorCode.invalidKey, message, nil); \
        return; \
    }
#define RNCS_STRING(argument) \
    RNCS_REQUIRE(RNCloudSyncIsString(argument), @"'" #argument "' must be a string.")
#define RNCS_STRING_OR_NULL(argument) \
    RNCS_REQUIRE(argument == nil || RNCloudSyncIsString(argument), @"'" #argument "' must be a string or null.")
#define RNCS_STRINGS(argument) \
    RNCS_REQUIRE(RNCloudSyncIsStringArray(argument), @"'" #argument "' must be an array of strings.")

#pragma mark - Event emission

// Buffers until JS has bound its listener.
//
// This is the fix for a crash three separate people reported against
// react-native-cloud-storage (#59, #60, #63): NSUbiquityIdentityDidChange can
// fire during startup, before JS binds the emitter, and the codegen'd
// std::function is still empty at that point - calling it throws
// std::bad_function_call, which aborts the process. Timing-dependent, so it
// shows up as a rare SIGABRT rather than something you hit while developing.
- (void)safeEmitEvent:(NSString *)name value:(NSDictionary *)payload
{
    // Sent under the lock too: that only queues the event for the JS thread, and
    // it keeps a new event from overtaking the buffered ones `eventsReady:` is
    // sending, or from going out after `invalidate`.
    @synchronized(self) {
        if ([_listenedEvents containsObject:name]) {
            [self dispatchEvent:name value:payload];
        } else if (![name isEqualToString:@"assetProgress"]) {
            // Not progress: JS starts every transfer, so whoever wants to follow
            // one listens by then, and later its figures are of no use.
            [self bufferEvent:name value:payload];
        }
    }
}

// What makes two pending events interchangeable, so only the newest is kept:
// an account change per provider (the current status matters, and whether any
// of them was another user), and a remote change per provider+reason (whose key
// lists are merged).
static NSString *RNCloudSyncCoalesceKey(NSString *name, NSDictionary *payload)
{
    if ([name isEqualToString:@"remoteChange"]) {
        return [NSString stringWithFormat:@"%@|%@|%@", name,
                payload[@"provider"] ?: @"", payload[@"reason"] ?: @""];
    }
    return [NSString stringWithFormat:@"%@|%@", name, payload[@"provider"] ?: @""];
}

// Caller holds @synchronized(self).
- (void)bufferEvent:(NSString *)name value:(NSDictionary *)payload
{
    NSString *key = RNCloudSyncCoalesceKey(name, payload);
    NSDictionary *value = payload;

    for (NSUInteger i = 0; i < _pendingEvents.count; i++) {
        NSDictionary *existing = _pendingEvents[i];
        if (![existing[@"key"] isEqualToString:key]) continue;

        if ([name isEqualToString:@"remoteChange"]) {
            // Both changes happened; the listener needs every key either named.
            NSMutableOrderedSet *keys = [NSMutableOrderedSet orderedSet];
            NSArray *previousKeys = existing[@"value"][@"keys"];
            NSArray *newKeys = payload[@"keys"];
            if ([previousKeys isKindOfClass:[NSArray class]]) [keys addObjectsFromArray:previousKeys];
            if ([newKeys isKindOfClass:[NSArray class]]) [keys addObjectsFromArray:newKeys];
            NSMutableDictionary *merged = [payload mutableCopy];
            merged[@"keys"] = keys.array;
            value = merged;
        } else if ([name isEqualToString:@"accountChange"]
                   && [existing[@"value"][@"identityChanged"] boolValue]
                   && ![payload[@"identityChanged"] boolValue]) {
            // Another user did sign in, whatever the account has done since.
            NSMutableDictionary *merged = [payload mutableCopy];
            merged[@"identityChanged"] = @YES;
            // The key-value store's status comes with that report only, and its
            // listeners would take CloudKit's status for their own without it.
            id kvStatus = existing[@"value"][@"kvStatus"];
            if (kvStatus != nil && merged[@"kvStatus"] == nil) merged[@"kvStatus"] = kvStatus;
            value = merged;
        }
        [_pendingEvents removeObjectAtIndex:i];
        break;
    }

    [_pendingEvents addObject:@{@"name": name, @"value": value, @"key": key}];
    while (_pendingEvents.count > kMaxPendingEvents) {
        [_pendingEvents removeObjectAtIndex:0];
    }
}

- (void)dispatchEvent:(NSString *)name value:(NSDictionary *)payload
{
#ifdef RCT_NEW_ARCH_ENABLED
    // Codegen names event properties `onFoo`; the legacy emitter uses the bare
    // name. The JS layer knows about this split and subscribes accordingly.
    if ([name isEqualToString:@"remoteChange"]) {
        [self emitOnRemoteChange:payload];
    } else if ([name isEqualToString:@"accountChange"]) {
        [self emitOnAccountChange:payload];
    } else if ([name isEqualToString:@"assetProgress"]) {
        [self emitOnAssetProgress:payload];
    }
#else
    [self sendEventWithName:name body:payload];
#endif
}

// JS calls this right after it attaches a listener for `eventName`.
//
// Only JS knows. On the New Architecture the emitter drops an event that has no
// listeners without a word, and the module gets that emitter when it is
// created, before JS can have attached anything: a buffer flushed then went
// nowhere. And by name, since the listeners of one app attach at different
// times: the store follows the account from its first operation on, and remote
// changes from the first listener on.
- (void)_eventsReadyInternal:(NSString *)eventName
{
    if (!RNCloudSyncIsString(eventName)) return;
    @synchronized(self) {
        [_listenedEvents addObject:eventName];
        NSIndexSet *ready = [_pendingEvents indexesOfObjectsPassingTest:
            ^BOOL(NSDictionary *event, NSUInteger index, BOOL *stop) {
                return [event[@"name"] isEqualToString:eventName];
            }];
        if (ready.count == 0) return;
        NSArray<NSDictionary *> *events = [_pendingEvents objectsAtIndexes:ready];
        [_pendingEvents removeObjectsAtIndexes:ready];
        for (NSDictionary *event in events) {
            [self dispatchEvent:event[@"name"] value:event[@"value"]];
        }
    }
}

#ifndef RCT_NEW_ARCH_ENABLED
- (NSArray<NSString *> *)supportedEvents
{
    return @[@"remoteChange", @"accountChange", @"assetProgress"];
}
#endif

#pragma mark - Constants

- (NSDictionary *)constantsToExport
{
    return [CloudSyncImpl.shared getConstants];
}

#ifdef RCT_NEW_ARCH_ENABLED
- (NSDictionary *)getConstants
{
    return [CloudSyncImpl.shared getConstants];
}
#endif

#pragma mark - Methods
//
// Each method is a thin pair: the protocol method the New Architecture calls,
// and an RCT_EXPORT_METHOD for the legacy bridge, both forwarding to the same
// Swift implementation. Only the export macro is #ifndef-guarded - the
// protocol-shaped method is defined unconditionally so there is one code path
// to read.

- (void)getAccountStatus:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared getAccountStatusWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(getAccountStatus:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self getAccountStatus:resolve reject:reject];
}
#endif

- (void)isAvailable:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared isAvailableWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(isAvailable:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self isAvailable:resolve reject:reject];
}
#endif

- (void)kvGetAccountStatus:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvGetAccountStatusWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetAccountStatus:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetAccountStatus:resolve reject:reject];
}
#endif

- (void)kvGetAccountId:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvGetAccountIdWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetAccountId:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetAccountId:resolve reject:reject];
}
#endif

- (void)kvGetItem:(NSString *)key resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(key)
    [CloudSyncImpl.shared kvGetItem:key resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetItem:(NSString *)key resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetItem:key resolve:resolve reject:reject];
}
#endif

- (void)kvSetItem:(NSString *)key value:(NSString *)value resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(key)
    RNCS_STRING(value)
    [CloudSyncImpl.shared kvSetItem:key value:value resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvSetItem:(NSString *)key value:(NSString *)value resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvSetItem:key value:value resolve:resolve reject:reject];
}
#endif

- (void)kvRemoveItem:(NSString *)key resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(key)
    [CloudSyncImpl.shared kvRemoveItem:key resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvRemoveItem:(NSString *)key resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvRemoveItem:key resolve:resolve reject:reject];
}
#endif

- (void)kvGetItems:(NSArray<NSString *> *)keys resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRINGS(keys)
    [CloudSyncImpl.shared kvGetItems:keys resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetItems:(NSArray<NSString *> *)keys resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetItems:keys resolve:resolve reject:reject];
}
#endif

- (void)kvSetItems:(NSArray<NSString *> *)keys values:(NSArray<NSString *> *)values resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRINGS(keys)
    RNCS_STRINGS(values)
    [CloudSyncImpl.shared kvSetItems:keys values:values resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvSetItems:(NSArray<NSString *> *)keys values:(NSArray<NSString *> *)values resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvSetItems:keys values:values resolve:resolve reject:reject];
}
#endif

- (void)kvRemoveItems:(NSArray<NSString *> *)keys resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRINGS(keys)
    [CloudSyncImpl.shared kvRemoveItems:keys resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvRemoveItems:(NSArray<NSString *> *)keys resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvRemoveItems:keys resolve:resolve reject:reject];
}
#endif

- (void)kvGetAllKeys:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvGetAllKeysWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetAllKeys:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetAllKeys:resolve reject:reject];
}
#endif

- (void)kvGetAllItems:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvGetAllItemsWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetAllItems:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetAllItems:resolve reject:reject];
}
#endif

- (void)kvSync:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvSyncWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvSync:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvSync:resolve reject:reject];
}
#endif

- (void)kvGetUsage:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared kvGetUsageWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(kvGetUsage:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self kvGetUsage:resolve reject:reject];
}
#endif

- (void)ckGetRecord:(NSString *)recordType recordName:(NSString *)recordName zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRING(recordName)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckGetRecord:recordType recordName:recordName zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckGetRecord:(NSString *)recordType recordName:(NSString *)recordName zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckGetRecord:recordType recordName:recordName zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}
#endif

- (void)ckSaveRecord:(NSString *)recordType recordName:(NSString *)recordName value:(NSString *)value zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRING(recordName)
    RNCS_STRING(value)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckSaveRecord:recordType recordName:recordName value:value zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckSaveRecord:(NSString *)recordType recordName:(NSString *)recordName value:(NSString *)value zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckSaveRecord:recordType recordName:recordName value:value zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}
#endif

- (void)ckDeleteRecord:(NSString *)recordName zoneName:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordName)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckDeleteRecord:recordName zoneName:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckDeleteRecord:(NSString *)recordName zoneName:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckDeleteRecord:recordName zoneName:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckGetUserId:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared ckGetUserIdWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckGetUserId:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckGetUserId:resolve reject:reject];
}
#endif

- (void)ckGetRecords:(NSString *)recordType recordNames:(NSArray<NSString *> *)recordNames zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRINGS(recordNames)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckGetRecords:recordType recordNames:recordNames zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckGetRecords:(NSString *)recordType recordNames:(NSArray<NSString *> *)recordNames zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckGetRecords:recordType recordNames:recordNames zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}
#endif

- (void)ckSaveRecords:(NSString *)recordType recordNames:(NSArray<NSString *> *)recordNames values:(NSArray<NSString *> *)values zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRINGS(recordNames)
    RNCS_STRINGS(values)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckSaveRecords:recordType recordNames:recordNames values:values zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckSaveRecords:(NSString *)recordType recordNames:(NSArray<NSString *> *)recordNames values:(NSArray<NSString *> *)values zoneName:(NSString *)zoneName encrypted:(BOOL)encrypted resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckSaveRecords:recordType recordNames:recordNames values:values zoneName:zoneName encrypted:encrypted resolve:resolve reject:reject];
}
#endif

- (void)ckDeleteRecords:(NSArray<NSString *> *)recordNames zoneName:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRINGS(recordNames)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckDeleteRecords:recordNames zoneName:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckDeleteRecords:(NSArray<NSString *> *)recordNames zoneName:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckDeleteRecords:recordNames zoneName:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckListRecordNames:(NSString *)recordType zoneName:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRING(zoneName)
    [CloudSyncImpl.shared ckListRecordNames:recordType zoneName:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckListRecordNames:(NSString *)recordType zoneName:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckListRecordNames:recordType zoneName:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckQueryRecordNames:(NSString *)recordType resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    [CloudSyncImpl.shared ckQueryRecordNames:recordType resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckQueryRecordNames:(NSString *)recordType resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckQueryRecordNames:recordType resolve:resolve reject:reject];
}
#endif

- (void)ckCreateZone:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(zoneName)
    [CloudSyncImpl.shared ckCreateZone:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckCreateZone:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckCreateZone:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckDeleteZone:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(zoneName)
    [CloudSyncImpl.shared ckDeleteZone:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckDeleteZone:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckDeleteZone:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckListZones:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared ckListZonesWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckListZones:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckListZones:resolve reject:reject];
}
#endif

- (void)ckSaveAsset:(NSString *)recordType recordName:(NSString *)recordName fieldName:(NSString *)fieldName fileUri:(NSString *)fileUri zoneName:(NSString *)zoneName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordType)
    RNCS_STRING(recordName)
    RNCS_STRING(fieldName)
    RNCS_STRING(fileUri)
    RNCS_STRING_OR_NULL(zoneName)
    [CloudSyncImpl.shared ckSaveAsset:recordType recordName:recordName fieldName:fieldName fileUri:fileUri zoneName:zoneName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckSaveAsset:(NSString *)recordType recordName:(NSString *)recordName fieldName:(NSString *)fieldName fileUri:(NSString *)fileUri zoneName:(NSString *)zoneName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckSaveAsset:recordType recordName:recordName fieldName:fieldName fileUri:fileUri zoneName:zoneName resolve:resolve reject:reject];
}
#endif

- (void)ckFetchAsset:(NSString *)recordName fieldName:(NSString *)fieldName zoneName:(NSString *)zoneName destinationUri:(NSString *)destinationUri resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordName)
    RNCS_STRING(fieldName)
    RNCS_STRING_OR_NULL(zoneName)
    RNCS_STRING_OR_NULL(destinationUri)
    [CloudSyncImpl.shared ckFetchAsset:recordName fieldName:fieldName zoneName:zoneName destinationUri:destinationUri resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckFetchAsset:(NSString *)recordName fieldName:(NSString *)fieldName zoneName:(NSString *)zoneName destinationUri:(NSString *)destinationUri resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckFetchAsset:recordName fieldName:fieldName zoneName:zoneName destinationUri:destinationUri resolve:resolve reject:reject];
}
#endif

- (void)ckCancelAsset:(NSString *)recordName fieldName:(NSString *)fieldName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(recordName)
    RNCS_STRING(fieldName)
    [CloudSyncImpl.shared ckCancelAsset:recordName fieldName:fieldName resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(ckCancelAsset:(NSString *)recordName fieldName:(NSString *)fieldName resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self ckCancelAsset:recordName fieldName:fieldName resolve:resolve reject:reject];
}
#endif

- (void)docIsAvailable:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared docIsAvailableWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(docIsAvailable:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self docIsAvailable:resolve reject:reject];
}
#endif

- (void)docSave:(NSString *)fileUri name:(NSString *)name resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(fileUri)
    RNCS_STRING(name)
    [CloudSyncImpl.shared docSave:fileUri name:name resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(docSave:(NSString *)fileUri name:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self docSave:fileUri name:name resolve:resolve reject:reject];
}
#endif

- (void)docFetch:(NSString *)name destinationUri:(NSString *)destinationUri timeoutMs:(double)timeoutMs resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(name)
    RNCS_STRING_OR_NULL(destinationUri)
    [CloudSyncImpl.shared docFetch:name destinationUri:destinationUri timeoutMs:@(timeoutMs) resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(docFetch:(NSString *)name destinationUri:(NSString *)destinationUri timeoutMs:(double)timeoutMs resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self docFetch:name destinationUri:destinationUri timeoutMs:timeoutMs resolve:resolve reject:reject];
}
#endif

- (void)docList:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    [CloudSyncImpl.shared docListWithResolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(docList:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self docList:resolve reject:reject];
}
#endif

- (void)docRemove:(NSString *)name resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject
{
    RNCS_STRING(name)
    [CloudSyncImpl.shared docRemove:name resolve:resolve reject:reject];
}

#ifndef RCT_NEW_ARCH_ENABLED
RCT_EXPORT_METHOD(docRemove:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self docRemove:name resolve:resolve reject:reject];
}
#endif

// The void methods, and so the ones where both architectures want the exact
// same selector: RCT_EXPORT_METHOD(setLogsEnabled:) expands to
// `-setLogsEnabled:`, which collides with the protocol method of the same name.
// The promise methods avoid this by accident - their legacy exports use
// `resolver:`/`rejecter:` where the protocol uses `resolve:`/`reject:`.
//
// So share one implementation and give each architecture a thin wrapper, the
// same shape react-native-background-downloader uses for its void methods.
#ifdef RCT_NEW_ARCH_ENABLED
- (void)eventsReady:(NSString *)eventName
{
    [self _eventsReadyInternal:eventName];
}
#else
RCT_EXPORT_METHOD(eventsReady:(NSString *)eventName)
{
    [self _eventsReadyInternal:eventName];
}
#endif

- (void)_setLogsEnabledInternal:(BOOL)enabled
{
    [CloudSyncImpl.shared setLogsEnabled:enabled];
}

#ifdef RCT_NEW_ARCH_ENABLED
- (void)setLogsEnabled:(BOOL)enabled
{
    [self _setLogsEnabledInternal:enabled];
}
#else
RCT_EXPORT_METHOD(setLogsEnabled:(BOOL)enabled)
{
    [self _setLogsEnabledInternal:enabled];
}
#endif

#ifdef RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
    return std::make_shared<facebook::react::NativeRNCloudSyncSpecJSI>(params);
}
#endif

@end
