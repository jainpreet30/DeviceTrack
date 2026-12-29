# Our own MDM for iPhones and iPads

> **Easier way first:** [Apple Business](README-APPLE-BUSINESS.md) needs no certificate and no MDM server. Use this one if Apple Business doesn't work for you, or if you need to lock devices from afar.

After a return, the iPhone or iPad is locked to DeviceTrack: nothing else opens until someone checks in.

| | How it locks | Unlocks at check-in |
|---|---|---|
| Returned in the app | The app locks the device itself | At once, also offline |
| 2 hours without use, or returned on the dashboard | The server locks it from afar | Needs Wi-Fi or mobile data |

The parts: **NanoMDM** speaks Apple's protocol, **DeviceTrack** decides when to lock, and the **iPhone app** locks itself.
The MDM is only given the right to manage profiles and read device details. It can't erase a device, clear its passcode or see what's on it.

> **Not tried on a real device yet.** Do every step with one spare iPhone first, then the tests in step 6.

## 1. What you need

- The DeviceTrack server from [README-SERVER.md](README-SERVER.md), always on, with its final address. **The address can't change later** without every device joining again.
- An Apple **MDM push certificate** and its private key (step 2).
- A Mac with **Apple Configurator** and a cable.
- The DeviceTrack app built from this version, with your own `BUNDLE_ID` in `ios/project.yml`.

## 2. Check your certificate

Apple has several certificates with similar names, and only the **MDM push certificate** works. On any computer with Node, in the `server` folder:

```
node scripts/mdm-cert.js check path/to/certificate.pem path/to/private.key
```

| It says | What to do |
|---|---|
| MDM push certificate | You're ready |
| MDM vendor certificate | One step left: number 4 below, if its key was made with number 2. Otherwise start at number 1 |
| App signing, app push or website certificate | It can't be used. Get the right one, below |

Never send the private key by chat or email, and never commit it.

### Getting one from Apple

Run the commands on one computer, in the `server` folder. Files are saved in `deploy/mdm/request`, which git ignores.

1. The **Account Holder** of your Apple Developer account [asks Apple](https://developer.apple.com/help/account/certificates/mdm-vendor-csr-signing-certificate) for an **MDM Vendor CSR Signing Certificate**. Apple decides, and doesn't say how long it takes.
2. Make the first request: `node scripts/mdm-cert-request.js start you@yourcompany.com IN`
3. When Apple has approved it: [developer.apple.com/account](https://developer.apple.com/account) → **Certificates → + → MDM CSR**. Upload `vendor.csr` and download the certificate (`mdm.cer`).
4. Sign the second request: `node scripts/mdm-cert-request.js sign path/to/mdm.cer`
5. At [identity.apple.com/pushcert](https://identity.apple.com/pushcert), sign in with a company Apple Account you'll still have next year. Choose **Create a Certificate**, upload `push-request.plist` and download the certificate.
6. Check it: `node scripts/mdm-cert.js check path/to/downloaded.pem ../deploy/mdm/request/push.key`

Use the downloaded file as `push.pem` and `push.key` from that folder in step 3. **Back up the whole folder** somewhere private, and write down which Apple Account you used: you need both every year.

## 3. Turn it on

On the server, with the updated files in place:

```bash
mkdir -p /opt/devicetrack/deploy/mdm/push
```

Copy the certificate there as `push.pem` and its key as `push.key`, then:

```bash
cd /opt/devicetrack/deploy && bash mdm-setup.sh
```

It checks the certificate, creates the keys, asks for the app's bundle ID, and starts NanoMDM.

**Back up** `deploy/.env`, `deploy/mdm/` and the `nanomdm-data` volume. If they're lost, every device has to join again.

## 4. Supervise the iPhone (erases it)

Apple only allows this lock on supervised devices. **Everything on the device is erased**, so back it up and sign out of iCloud first.

1. Connect it to the Mac and open **Apple Configurator**.
2. Select the device → **Prepare** → **Manual Configuration**.
3. Tick **Supervise devices**. Leave **Allow devices to pair with other computers** on. Choose **Do not enroll in Device Management** (step 5 does that).
4. Finish, set the iPhone up, and check **Settings → General → About**: it says the iPhone is supervised.

## 5. Join it

1. Install DeviceTrack and enroll it as usual. If the iPhone was in DeviceTrack before, it may appear as a new device.
2. On the dashboard, open the device → **Lock until check-in** → **Download setup profile**.
3. Send that file to the Mac or the iPhone (AirDrop, or **Add → Profiles** in Apple Configurator) and install it. On the iPhone: **Settings → General → VPN & Device Management**.
4. Delete the file. It holds that device's private key and only works for that device.

Within a minute the dashboard should say **Managed, unlocked**.

Turn off **Lock after returning** in the app if it was on: it also turns Wi-Fi off, and the server then can't reach the device.

## 6. Test it before doing the others

| Do this | It should |
|---|---|
| Return it in the app, then try to go Home | Stay in DeviceTrack |
| Lock and unlock the screen | Still show DeviceTrack |
| Check in | Unlock at once |
| Do the same in Airplane Mode | Work the same |
| Return it, restart it, unlock it | Be locked to DeviceTrack. **Unsure: note what happens** |
| Check in, then **Mark returned** on the dashboard | Lock within a minute. **Unsure: Apple documents this only for automatically enrolled devices** |
| Check in again | Unlock within a minute |
| Leave it unused for 2 hours | Lock |

## If something goes wrong

| Problem | Do this |
|---|---|
| A device is stuck | Dashboard → device → **Unlock now**. It needs internet |
| Stuck and offline | Connect it to the supervising Mac and remove the profiles in Apple Configurator. Last resort: erase it in recovery mode |
| "Not supervised" | Repeat step 4, then step 5 |
| "Setup failed" | Remove the management profile on the device, then repeat step 5 |
| Nothing happens | `docker compose logs --tail 50 nanomdm devicetrack` |

## Every year

**Renew** the push certificate at [identity.apple.com/pushcert](https://identity.apple.com/pushcert) with the **same Apple Account**, replace `mdm/push/push.pem` (and `push.key` if it changed), and run `mdm-setup.sh` again. Don't create a new one: every device would have to join again. The dashboard warns 45 days ahead.

## Good to know

- Someone who has checked in can remove the profile in Settings. The dashboard then shows **Not managed**. Only devices added to Apple Business can prevent that.
- Each device's own certificate lasts 10 years.
- `/health`, the phone API and the dashboard work the same when the MDM is off.
