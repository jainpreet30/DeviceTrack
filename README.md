# DeviceTrack

Find any test phone from **Mattermost** (or Slack): who has it, or which office (A or B) it's sitting in.

```
/device pixel 7
#3 Pixel 7 · Android 14 — 🔴 @rahul · Office B · since today 11:20
```

| Part | Folder | What it does |
|---|---|---|
| Server + chat bot | `server/` | Node.js. Stores devices and check-outs, works out the office from the phone's public IP, runs `/device`, keeps a live dashboard post, sends reminders. Works with Mattermost (default) or Slack. |
| Android app | `android/` | Kotlin. After **every unlock**, if nobody is checked in, it shows a full-screen "Who's using this phone?" list. It reports every 15 minutes and has an ongoing notification with **Return device**. |
| iOS app | `ios/` | SwiftUI. A Lock Screen widget shows who has the phone; Shortcuts actions run from Wi-Fi/app automations; push reminders. iOS cannot open an app on unlock, so these get as close as Apple allows. |

## How it works

- **Office detection:** Office A and B use different internet connections, so each has its own **public IP**. Every request a phone makes reaches the server from its office's IP, and the server maps that to Office A or B. Phones need no GPS or Wi-Fi permission. On mobile data a phone shows as "away from office (last in A)".
- **Check-in:**
  - Android shows the check-in screen on unlock.
  - iOS shows it whenever the app opens, through the widget tap, a Shortcuts automation, or a push reminder.
  - From a laptop: `/device take pixel 7`.
- **Rules**, checked every 10 minutes:
  - **Auto-return.** An Android phone nobody has used (unlocked) for 2 hours returns itself, and the previous holder gets a DM. The phone keeps the time, so it also works offline and while asleep. The server does the same for a phone charging on office Wi-Fi. Change it with `AUTO_RETURN_HOURS` (0 = off). iOS doesn't tell apps when the phone is used, so an iPhone or iPad counts opening DeviceTrack and its Shortcuts actions as use. 10 minutes before the time is up it asks "Still using this iPhone?", and without an answer the server returns it.
  - **Long-hold reminder.** After 48 hours, the holder gets a "Still using it?" DM with buttons, once a day.
  - **Missing.** If a device hasn't reported for 3 days, the log channel gets a message.
  - **Moved.** When a phone shows up on the other office's network, the log channel gets a message.
  - **iOS nudge.** When a Shortcuts automation reports that an iPhone is in use and nobody is checked in, it gets a "Who's using this iPhone?" push, at most once an hour.

## Commands

| Command | |
|---|---|
| `/device` · `/device list [android\|ios\|free\|taken\|A\|B]` | All devices and their status |
| `/device pixel 7` | Where is it / who has it (`#3` works too) |
| `/device take pixel 7` | Put it under your name |
| `/device return [pixel 7]` | Give it back |
| `/device mine` | What you have |
| `/device request pixel 7` | DMs the holder a **Hand it over** button |
| `/device rename #3 Pixel 7 (QA)` · `/device remove #3` · `/device sync` | Admin |

**Dashboard:**
- **Mattermost:** the bot keeps one pinned post in a dashboard channel up to date, as a table of every device, its holder and its office. It's edited a few seconds after any change.
- **Slack:** the bot's Home tab shows the same, with Take / Return / Request buttons.

## Web dashboard

Open the server's address in a browser (for example `https://devicetrack.example.com/`) and sign in with `DASHBOARD_PASSWORD`. Without that setting the dashboard is off.

- **Devices:** every phone with its office, holder, battery and when it was last seen, plus counts per office. You can search, filter, and export to CSV. Click a device to assign it, mark it returned, reassign it, edit its name, asset tag or notes, put it in maintenance (nobody can check it out), or remove it. **Add device** is for phones without the app; you set their office by hand.
- **Developers:** the names shown on the phones' check-in screen. Add people who don't use chat, rename them, or deactivate them, which returns whatever they hold and keeps their history. People synced from Mattermost or Slack are managed there.
- **Activity:** every check-out, return, auto-return, office move, enrollment and change, with who did it.

The page updates itself every few seconds. Anyone with the password can make changes. The name typed at sign-in only labels entries in the activity log and is not checked.

Buttons in DMs (**Hand it over**, **Still using it** / **Mark returned**) are signed for the person they were sent to, so nobody else can press them.

---

## Setup

> **No server yet?** Follow [deploy/README-SERVER.md](deploy/README-SERVER.md). It sets up Mattermost, DeviceTrack, the database and HTTPS on one cloud server, and creates the bot, `/device` command and channels for you. Then continue at **3. Android phones** below.

### 1. Server

It needs to be reachable by your Mattermost server and by phones in both offices, and it needs HTTPS. Phones on office Wi-Fi must reach it through the internet, not over the office LAN, so the server sees each office's public IP. Any Node 22+ host works: Render, Railway, Fly.io, or a small VM. A `Dockerfile` is included.

```powershell
cd server
npm install
copy .env.example .env    # then fill it in
npm start
```

- **Database:** set `DATABASE_URL` to a Postgres URL (Supabase or Neon free tier is plenty), or `pglite:./data/pglite` for embedded Postgres on a persistent disk.
- **Behind a hosting proxy**, set `TRUST_PROXY=true`, or every phone will look like it's at the proxy's address.
- **Office IPs:** from a phone on Office A Wi-Fi, open `https://YOUR-SERVER/api/ip`. Put the `ip` it shows into `OFFICES` for A, then repeat in Office B and restart.
  - If the address contains `:` it's IPv6. It can change per device, so add the range instead (e.g. `2001:db8:1234::/48`).
  - If the office IP isn't static, ask your ISP for one, or add the whole range.
- **Tests:** `npm test`.

### 2a. Mattermost setup (default)

You need to be a Mattermost system admin for steps 1–2.

1. **Bot account:**
   - Go to System Console → Integrations → Bot Accounts, and set **Enable Bot Account Creation** to true.
   - Then go to Integrations → **Bot Accounts → Add Bot Account**, with username `devicetrack`.
   - Copy its **access token** into `MATTERMOST_BOT_TOKEN`.
2. **Let Mattermost call DeviceTrack:**
   - Go to System Console → Integrations → Integration Management, and enable **custom slash commands**.
   - If DeviceTrack runs on your internal network, add its host to System Console → Environment → Developer → **Allow untrusted internal connections to**. Mattermost refuses to call internal addresses otherwise.
3. **Slash command:** in each team, go to Integrations → **Slash Commands → Add Slash Command**:
   - Trigger word: `device`
   - Request URL: `https://YOUR-SERVER/mattermost/command`
   - Request method: **POST**
   - Autocomplete: on, with hint `[list | pixel 7 | take pixel 7 | return | mine | request pixel 7 | help]`

   Copy the **token** it shows into `MATTERMOST_SLASH_TOKEN`. For several teams, comma-separate the tokens.
4. **Channels:**
   - Create `~device-log` and `~device-dashboard`, and add the bot to both.
   - Put their channel IDs into `MATTERMOST_LOG_CHANNEL` and `MATTERMOST_DASHBOARD_CHANNEL`. Find an ID under the channel menu → **View Info**.
5. **Developer list:** set `MATTERMOST_DEVELOPERS_CHANNEL` to a channel the developers are in, or `MATTERMOST_TEAM_ID` for a whole team. Add the bot to that channel. These people are the names shown on the phones.
6. **Remaining settings:**
   - Set `PUBLIC_URL` to the address Mattermost uses to reach DeviceTrack. The buttons call `PUBLIC_URL/mattermost/actions`.
   - Set `TIMEZONE` (e.g. `Asia/Kolkata`) so times in messages read right.

Restart the server. The log should say `chat: mattermost` and `synced N developers`, and the dashboard post appears.

### 2b. Slack app (instead of Mattermost)

Set `CHAT_PLATFORM=slack`, then:

1. At api.slack.com/apps, choose **Create New App → From a manifest** and paste `slack-app-manifest.yml`, with `YOUR-SERVER` replaced.
2. Install it to the workspace, then copy the **Bot Token** (`xoxb-…`) and the **Signing Secret** into `.env`.
3. Create a log channel (e.g. `#device-log`) and invite `@DeviceTrack` to it. Put its channel ID in `SLACK_LOG_CHANNEL`.
4. Put the ID of a channel the developers are in into `SLACK_DEVELOPERS_CHANNEL`. Its members are the names shown on the phones. Invite the bot there too if the channel is private.

### 3. Android phones

Build it once: `cd android` then `.\gradlew assembleDebug`. The APK is `app/build/outputs/apk/debug/app-debug.apk`. Install it on each phone with `adb install -r app-debug.apk`, or share the APK file.

On each phone (about 2 minutes):

1. Open **DeviceTrack**, enter the server URL, the enrollment key, and a name (e.g. "Pixel 7"). Tap **Enroll**.
2. Work through the **Setup checklist** on that screen:
   - allow **Display over other apps** (this is what shows the check-in screen after unlock)
   - allow notifications
   - turn off battery optimization
   - allow **Lock the phone when returned** (device admin; it can only lock the screen). Without it, the check-in screen comes up 15 seconds after a return instead
3. On Xiaomi/Redmi/POCO, Oppo/Realme, Vivo, OnePlus, Huawei/Honor and Samsung: in **App info**, allow **Autostart** / background activity and set battery to **Unrestricted**. These phones kill background apps otherwise.
4. Lock and unlock the phone. You should see "Who's using this phone?".

Keep building from the same computer, or set up a shared release key. Android ties the phone's ID to the signing key, and a reinstall with the same key keeps the device's history.

### 4. iPhones and iPads (needs a Mac with Xcode 15+)

1. `brew install xcodegen`, then `cd ios`, then `xcodegen`.
2. In `project.yml`, set `DEVELOPMENT_TEAM`, `BUNDLE_ID` and `APP_GROUP_ID` (marked `CHANGE ME`), then run `xcodegen` again and open `DeviceTrack.xcodeproj`.
3. Install it on the test iPhones. Pick one:
   - **TestFlight** (internal testers). Builds expire after 90 days, so re-upload periodically.
   - **Ad hoc**. The test devices are usually registered in your developer account already.
4. **Push (needed for Ring phone and Get location):** on developer.apple.com, create a key with Apple Push Notifications. Put it in `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_BUNDLE_ID` (the app's bundle ID) on the server, and restart it. Keep the key file private: it can only be downloaded once.

The project includes an app icon and runs on iPhone and iPad (iOS / iPadOS 17 or later). A free Apple account can't sign it, because it uses push notifications.

Use an `https` server address. Plain `http` to a local IP address may be blocked by iOS.

On each iPhone or iPad (about 3 minutes). The app's status screen lists these steps too:

1. Open DeviceTrack, enroll, and allow notifications.
2. **Lock Screen widget:** long-press the Lock Screen → Customize → add **DeviceTrack**. It shows the holder before unlocking, and tapping it opens check-in.
3. **Shortcuts → Automation → + → Wi-Fi**: pick the Office A network and the Office B network. Choose **Run Immediately**, then the action **Update DeviceTrack location**.
4. Optional: **Shortcuts → Automation → + → App**: pick the apps you test. Choose **Is Opened → Run Immediately → New Blank Automation**. On iOS 26 or later, add the single action **Require check-in**. On older versions, add **Does this device need check-in?**, then **If** (result is true) with **Check in to DeviceTrack** inside it. Leave out DeviceTrack and Shortcuts themselves. It only asks when nobody has the phone.
5. Optional: **Shortcuts → Automation → + → Charger → Is Connected**, then the action **Return device in DeviceTrack**. Set its **Office** if the charger never moves; leave it empty to be asked each time.
6. Optional, **lock after returning:** iOS only allows this through Shortcuts. Make a shortcut named exactly **DeviceTrack Return** with **Lock Screen**. Then turn on **Lock after returning** in the app. If you made this shortcut before, remove **Set Wi-Fi** (Off) from it and turn off **My shortcut also turns Wi-Fi off** in the app: without Wi-Fi the phone can't be found.
7. **Find a lost iPhone:** tap **Allow location** in the app's setup steps, choose **Allow While Using App**, tap it again and choose **Change to Always Allow**. Keep **Precise Location** on.

### 5. Lock iPhones and iPads until check-in (optional)

An app alone can't lock an iPhone. On a supervised device it can, so a returned iPhone or iPad stays locked to DeviceTrack until someone checks in. Each device is erased once to set this up.

- **Apple Business (start here):** no certificate and no extra server. Follow [deploy/README-APPLE-BUSINESS.md](deploy/README-APPLE-BUSINESS.md).
- **Our own MDM:** can also lock from afar, but needs an Apple MDM push certificate and an always-on server. Follow [deploy/README-MDM.md](deploy/README-MDM.md).

## Limits worth knowing

- **iOS can't show anything on unlock.** Apple doesn't allow it. The widget, automations and pushes cover most cases, and `/device take` covers the rest.
- **Android background limits.** Some Android skins still stop background services despite the settings above. If a phone goes quiet, the "hasn't reported in 3 days" message flags it.
- **Office detection depends on the IPs in `OFFICES`.** Without a match (VPN, mobile data, no IPs set), the phone shows the office picked at check-in or return, which the server remembers per developer. Auto-return only trusts office Wi-Fi, never a picked office.
- **Offline phones:** check-outs, new names and returns are saved on the phone and sent in order, with their real time, once it can reach the server. Android sends them by itself; an iPhone sends them when the app is opened, on a background refresh, or from the office Wi-Fi automation. The dashboard shows the old holder until then.
- **Wi-Fi on a returned Android phone** stays on, so the phone can be found. To save battery on a phone, turn on **Turn Wi-Fi off after a return** in its panel on the dashboard: its Wi-Fi then goes off once the server has the return, comes on for a moment about every 15 minutes to hear if it should ring, and stays on again from the next check-in. Switching Wi-Fi needs `targetSdk 28`, so the app has to be installed directly, not from the Play Store.
- **Ring phone** (Android, on the dashboard) plays a loud alarm, vibrates and blinks the light, also when the phone is locked or silent, until someone taps **Found it** or for 2 minutes. The phone must be on and able to reach the server. If it's offline, it rings if it connects within 30 minutes; until then the dashboard shows who had it last, where, and its battery.
- **Get location** (Android, on the dashboard) asks the phone where it is, once; it's never tracked in between, and the activity log shows who asked. The request stays open until the phone is found or someone clicks **Cancel**: an offline phone answers when it connects, and one that can't tell yet tries again every 5 minutes (every 15 after half an hour). Location must be on and allowed **all the time** (the app's setup card asks). To do both once over USB instead, run `android/allow-location.ps1` with the phone connected: it allows location all the time, and lets the app switch location on for an answer and off again (the activity log says so). Repeat it only after uninstalling the app. Indoors expect 20–100 m, so it also sends the Wi-Fi access point it's on: name each one once on the dashboard ("Office 305, meeting room"). A router with 2.4 and 5 GHz counts as two.
- **Ring phone and Get location on iPhones and iPads** use the same buttons, but go through Apple's push service, so they need the push key (setup step 4).
  - **Ring** sends an alert with a 24-second alarm five times, about two minutes in all, with a **Found it** button (press and hold the alert). Opening DeviceTrack also counts as found. On mute it only vibrates, unless DeviceTrack is open on it. Focus and Do Not Disturb can silence it.
  - **Location** is asked again every 20 minutes until it's known; Apple decides when the phone really wakes up. If someone swiped DeviceTrack away in the app switcher, or after a restart until the first unlock, it only answers once DeviceTrack is opened. Nothing can switch location on from the dashboard, and there is no Wi-Fi switch.
  - **Two extras are off,** because the App ID needs them turned on first (developer.apple.com → Identifiers): **Time Sensitive Notifications**, to ring through Focus, and **Access Wi-Fi Information**, to say which Wi-Fi point it's on. Then add `com.apple.developer.usernotifications.time-sensitive: true` and `com.apple.developer.networking.wifi-info: true` to the app's entitlements in `ios/project.yml`.
- **Wiping a phone removes the app.** Reinstall and enroll again. Using the same name is fine; on Android the old record is reused automatically.
