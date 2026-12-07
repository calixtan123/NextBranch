/** Explicitly registers the iOS module used by Expo Notifications. */
const { readFileSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, join } = require('node:path');

const fromNotifications = createRequire(require.resolve('expo-notifications/package.json'));
const applicationDirectory = dirname(fromNotifications.resolve('expo-application/package.json'));
const configPath = join(applicationDirectory, 'expo-module.config.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));

// SDK 58 relies on finding the Swift class by scanning the package. When Expo's
// scanner misses it, the explicit list still registers it in ExpoModulesProvider.
if (config.apple?.modules === undefined) {
  config.apple = { ...config.apple, modules: ['ApplicationModule'] };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
}
