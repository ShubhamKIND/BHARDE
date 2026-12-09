import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.bharde.app',
  appName: 'BHARDE',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
