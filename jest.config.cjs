module.exports = {
  preset: '@react-native/jest-preset',
  resetMocks: true,
  setupFiles: ['<rootDir>/__mocks__/RNCloudSync.js'],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'],
  // None takes a second here. This is for a machine that is slow or busy.
  testTimeout: 60_000,
  modulePathIgnorePatterns: ['<rootDir>/example', '<rootDir>/lib'],
  collectCoverageFrom: ['src/**/*.ts', '!src/specs/**', '!src/**/__tests__/**'],
}
