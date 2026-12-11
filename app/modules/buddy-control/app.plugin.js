// Lets Buddy shrink to a floating orb (picture-in-picture) instead of
// disappearing when you leave the app.
const { withAndroidManifest } = require('expo/config-plugins');

module.exports = function withBuddyControl(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    const main = app?.activity?.find((a) => a.$['android:name'] === '.MainActivity');
    if (!main) throw new Error('buddy-control: MainActivity not found in AndroidManifest.xml');
    main.$['android:supportsPictureInPicture'] = 'true';
    main.$['android:resizeableActivity'] = 'true';
    const changes = new Set((main.$['android:configChanges'] || '').split('|').filter(Boolean));
    for (const c of ['screenSize', 'smallestScreenSize', 'screenLayout', 'orientation']) changes.add(c);
    main.$['android:configChanges'] = [...changes].join('|');
    return cfg;
  });
};
