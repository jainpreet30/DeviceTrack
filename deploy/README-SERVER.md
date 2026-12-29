# Creating the server: step by step

At the end you'll have **one cloud server** running:

- **Mattermost**, your team chat (free, open-source Team Edition)
- **DeviceTrack**, the phone tracker and the `/device` bot
- **Postgres**, the database for both
- **Caddy**, which gives both addresses HTTPS automatically

Total time: about an hour. Cost: about $24/month for the server.

---

## Step 1: Rent a server (10 min)

Any cloud provider works (DigitalOcean, Hetzner, AWS Lightsail, Vultr...). With **DigitalOcean**:

1. Sign up at digitalocean.com, then go to **Create → Droplets**.
2. Choose these settings:
   - **Region:** the one closest to your offices
   - **Image:** Ubuntu 24.04 LTS
   - **Size:** Basic, Regular, **4 GB RAM / 2 CPUs**. Mattermost needs the memory.
   - **Authentication:** password (simplest) or an SSH key
3. Click **Create**, then copy the server's **IP address** (e.g. `164.92.10.20`).
4. Under **Networking → Firewalls**, create a firewall that allows inbound **22, 80 and 443** (TCP), plus **443 UDP**, and attach it to the droplet.

## Step 2: Choose the two web addresses (2 min)

You need one address for Mattermost and one for DeviceTrack. Pick one option:

- **You own a domain** (e.g. `yourcompany.com`): in your domain's DNS settings, add two **A records** pointing at the server IP:
  - `chat` → `164.92.10.20`
  - `devicetrack` → `164.92.10.20`
- **No domain:** skip this step. The setup script offers free addresses that already point at your server, like `chat.164-92-10-20.sslip.io`. They work fine, and you can switch to your own domain later.

## Step 3: Copy DeviceTrack to the server (5 min)

On **this Windows PC**, in PowerShell:

```powershell
cd E:\Documents\Projects\DeviceTrack
```
```powershell
tar -czf devicetrack.tgz --exclude=node_modules --exclude=data --exclude=deploy/mdm server deploy
```
```powershell
scp devicetrack.tgz root@164.92.10.20:/root/
```

Replace `164.92.10.20` with your server's IP. The first time, type `yes` to trust the server, then enter its password.

## Step 4: Run the setup script (10 min)

Log in to the server:

```powershell
ssh root@164.92.10.20
```

You're now typing on the server. Unpack the files and run setup:

```bash
mkdir -p /opt/devicetrack && tar -xzf /root/devicetrack.tgz -C /opt/devicetrack
```
```bash
cd /opt/devicetrack/deploy && bash setup.sh
```

The script installs Docker, then asks four questions:

1. **Server IP**: press Enter, it's detected.
2. **Mattermost address**: type `chat.yourcompany.com`, or press Enter for the free address.
3. **DeviceTrack address**: type `devicetrack.yourcompany.com`, or press Enter.
4. **Time zone**: e.g. `Asia/Kolkata`.

It generates the passwords and starts everything. At the end it prints your two addresses and the **enrollment key**. Write that key down; you type it on each phone.

✅ **Check:** open `https://<DeviceTrack address>/health` in your browser. It should show `{"ok":true,...}`. If it doesn't load yet, wait a minute: the HTTPS certificate is being created.

## Step 5: Create your Mattermost admin account and team (5 min)

1. Open `https://<Mattermost address>` in your browser.
2. **Create an account.** The first account on the server automatically becomes the **system admin**.
3. **Create a team**, e.g. "QA Team".
4. Invite your developers: in the team menu, choose **Invite People** and copy the invite link. Everyone can use the browser, or the Mattermost desktop and phone apps. In the app, enter your Mattermost address as the server.

## Step 6: Connect DeviceTrack to Mattermost (2 min)

Back in the server terminal, run:

```bash
cd /opt/devicetrack/deploy
```
```bash
docker compose run --rm -it -v ./.env:/deploy/.env devicetrack node scripts/mattermost-setup.js
```

1. Log in with the admin account from Step 5.
2. If you have several teams, pick the team that should use `/device`.

The script creates:
- the `devicetrack` bot account
- the `/device` command
- the **~device-log** and **~device-dashboard** channels

It saves everything into the settings file. Then restart DeviceTrack:

```bash
docker compose up -d devicetrack
```

✅ **Check:** in Mattermost, type `/device help` in any channel. You should get the help text. **~device-dashboard** should have a pinned "📱 Test devices" post.

## Step 7: Tell DeviceTrack which office is which (10 min, one person in each office)

1. In **Office A**, on a phone connected to the office Wi-Fi with mobile data **off**, open `https://<DeviceTrack address>/api/ip`. Note the `ip` value.
2. Do the same in **Office B**.
3. On the server, open the settings file:
   ```bash
   nano /opt/devicetrack/deploy/.env
   ```
4. Change the `OFFICES` line to the following, keeping the single quotes, then save with Ctrl+O, Enter, Ctrl+X:
   ```
   OFFICES='[{"id":"A","name":"Office A","ips":["<Office A ip>"]},{"id":"B","name":"Office B","ips":["<Office B ip>"]}]'
   ```
5. Restart DeviceTrack:
   ```bash
   docker compose up -d devicetrack
   ```

✅ **Check:** open `/api/ip` again in each office. It should now show `"office":{"id":"A"...}` or `B`.

**Common cases:**
- **The address contains `:`.** It's IPv6, which can change per phone. Use the first 3 groups plus `::/48`, e.g. `2001:db8:1234::/48`.
- **Both offices show the same IP.** They share one internet connection, and IP-based detection can't tell them apart. Ask for the Wi-Fi-name option instead.
- **The office IP changes now and then.** Ask your internet provider for a static IP.

## Step 8: Set up the phones

Follow **"3. Android phones"** and **"4. iPhones"** in the main [README.md](../README.md):
- Server URL: `https://<DeviceTrack address>`
- Enrollment key: the one from Step 4

To see the enrollment key again:

```bash
grep ENROLL_KEY /opt/devicetrack/deploy/.env
```

---

## Everyday commands (on the server, in `/opt/devicetrack/deploy`)

| What | Command |
|---|---|
| See what's running | `docker compose ps` |
| DeviceTrack log | `docker compose logs -f devicetrack` |
| Mattermost log | `docker compose logs -f mattermost` |
| Restart everything | `docker compose restart` |
| Apply a changed `.env` | `docker compose up -d` |

**Update DeviceTrack:** copy a new `devicetrack.tgz` as in Step 3, then run:
```bash
tar -xzf /root/devicetrack.tgz -C /opt/devicetrack && cd /opt/devicetrack/deploy && docker compose up -d --build devicetrack
```

**Update Mattermost:** change `MATTERMOST_VERSION` in `.env` (e.g. `12.2`), then `docker compose up -d`. Read Mattermost's release notes before major version jumps.

**Daily backup** of both databases, kept for 14 days. Run this once to install it:
```bash
(crontab -l 2>/dev/null; echo '0 2 * * * cd /opt/devicetrack/deploy && docker compose exec -T postgres pg_dumpall -U app | gzip > /root/backup-$(date +\%F).sql.gz && find /root -name "backup-*.sql.gz" -mtime +14 -delete') | crontab -
```
Also turn on your provider's weekly server backups (DigitalOcean: **Backups** tab, about 20% extra).

**Optional: email.** Mattermost works without email using invite links, but password resets need it. Add SMTP settings under **System Console → Environment → SMTP**.
