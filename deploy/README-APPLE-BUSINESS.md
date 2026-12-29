# Lock iPhones and iPads until check-in, with Apple Business

After a return, the iPhone or iPad stays in DeviceTrack: nothing else opens until someone checks in. Apple Business gives the app permission, and the app locks and unlocks the device itself, also offline.

No MDM certificate, no MDM server and no public address are needed. The DeviceTrack server can stay on your office network.

> **Not tried on a real device yet.** Apple doesn't say whether Apple Business accepts this permission profile. Do every step with **one spare iPhone** first.

## 1. Before you start

- An [Apple Business](https://business.apple.com) account that Apple has **verified**. To sign up, see [Apple's steps](https://support.apple.com/guide/business/sign-up-and-verify-your-organization-axm402206497/web).
- One spare iPhone or iPad on iOS 17 or later that **can be erased**.
- A second iPhone, with Apple's free **Apple Configurator** app.
- A Mac with Xcode, and your Apple Developer account.
- The app's bundle ID. Pick one and use it everywhere, for example `com.yourcompany.devicetrack`. In `ios/project.yml`, set `BUNDLE_ID`, `APP_GROUP_ID` (`group.` + the bundle ID) and `DEVELOPMENT_TEAM`.

## 2. Upload the permission profile (nothing is erased yet)

1. On the computer with this project, in the `server` folder:

   ```
   node scripts/ios-lock-profile.js com.yourcompany.devicetrack
   ```

2. In Apple Business: **Devices → Configurations → All Configurations → Add** next to **Custom**.
3. Name it `DeviceTrack lock`, choose **File**, pick `devicetrack-lock-permission.mobileconfig`, then **Upload**.
4. Choose **iOS/iPadOS**, then **Next**. A note that it needs supervision is fine. **Save**.

**If Apple Business refuses the file, stop here.** Note the message and don't erase anything. [Our own MDM](README-MDM.md) or another MDM is then the way.

## 3. Turn on device management and make a Blueprint

1. **Devices → Management Services → Add new device management service → Turn on included device management → Continue**. Skip this if it's already on.
2. **Devices → Blueprints → Add (+) → Custom Blueprint → Continue**.
3. Name it `Shared test phones`, add the `DeviceTrack lock` configuration, then **Add Blueprint**.

## 4. Turn it on in the DeviceTrack server

Add to the server's `.env`, then restart it:

```
IOS_LOCK=apple-business
IOS_BUNDLE_ID=com.yourcompany.devicetrack
```

## 5. Add the iPhone (erases it) and install the app

**Everything on it is erased.** Back it up and sign out of iCloud first.

1. Erase it: **Settings → General → Transfer or Reset → Erase All Content and Settings**.
2. On the second iPhone, open **Apple Configurator** and sign in with your Apple Business account. In its settings, share the Wi-Fi and set the assignment to **Default**. In Apple Business, the default for iPhone and iPad must be the included device management.
3. Turn on the erased iPhone and go as far as **Choose a Wi-Fi Network**. **Stop there.**
4. Hold the two iPhones close together and scan the picture, or use **Pair Manually** and type the code.
5. When it's done, tap **Erase and Shut Down**.
6. In Apple Business: **Devices → Blueprints → Shared test phones → Edit → Devices**, add the iPhone, then **Save**.
7. Turn the iPhone on and finish its setup. **Settings → General → About** should say it's supervised.
8. Connect it to the Mac. Run `xcodegen` in `ios/`, open the project, choose the iPhone and press **Run**. If asked, turn on **Settings → Privacy & Security → Developer Mode**.
9. Open DeviceTrack and enroll the iPhone.
10. On the dashboard, open the iPhone → **Lock until check-in** → **Turn on**. In the app, turn off **Lock after returning** if it was on.

For the first 30 days, whoever has the device can release it from management. Apple's own steps: [add devices](https://support.apple.com/guide/business/add-devices-using-apple-configurator-axm200a54d59/web), [Blueprints](https://support.apple.com/guide/business/apply-blueprints-axm0d43737a4/web), [custom configurations](https://support.apple.com/guide/business/custom-configuration-axmcf4de99c4/web).

## 6. Test it before doing the others

| Do this | It should |
|---|---|
| Return it in the app, then try to go Home | Stay in DeviceTrack. The dashboard says **locked** |
| Check in | Unlock at once |
| Do both in Airplane Mode | Work the same |
| Return it, restart it, unlock it | **Unsure: note what happens** |
| Return it, then press **Unlock now** on the dashboard | Unlock within about 15 seconds |

If the dashboard shows **lock problem**, the device isn't supervised or doesn't have the profile.

## Returned after 2 hours, or on the dashboard

The app can only lock while it's open, so these devices lock **as soon as DeviceTrack is next opened**. To make that happen by itself, add the Shortcuts automation from the app's setup list (**Check in when testing starts**): opening a chosen app then opens DeviceTrack, and it locks there. Choose as many apps as you can.

If that isn't strong enough, [our own MDM](README-MDM.md) may be able to lock from afar.

## If a device gets stuck

- Dashboard → device → **Unlock now**. The device needs to reach the server.
- Or check in on the device, which also works offline.
- Or take the configuration off the device in Apple Business.
