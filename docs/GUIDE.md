# Guide

Everything about running Sentlight day to day. To set it up, see the [README](../README.md).

## Install the extension

`npm run setup` and `npm run deploy` build the extension for your server's address and put the download on your website. The extension can only ask to connect to that address, or to a server on your own computer.

The easiest way to install it is to sign in to the website, choose **Get the extension**, and follow the steps. The website also shows when it's installed or needs an update. To install it from this project instead:

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Choose **Load unpacked**, then select the `dist/extension` folder (made by `npm run build`).
4. On the page that opens, enter **your own** Sentlight email and password, **not your Gmail password**. The server address is already filled in under **Advanced**. If your password is temporary, choose your own on the Sentlight website first.
5. Choose **Sign in**. If Chrome asks, allow access to your server. You can then change your settings.
6. Reload Gmail.

Keep the folder where it is, because Chrome loads the extension from there. Extensions installed this way don't update automatically. To update, replace the files in that folder, choose the reload icon for Sentlight in `chrome://extensions`, then refresh Gmail. You stay signed in.

## If something goes wrong

- **"Refresh Gmail to keep tracking"** (earlier versions say **"Extension context invalidated"**): Sentlight was updated or reloaded while Gmail was open. If you're writing an email, choose **Keep editing** and wait for Gmail to save your draft. Then refresh Gmail, open the draft and send it.
- **A connection or CORS error for the old `workers.dev` address:** version 0.9.0 or later fixes this automatically and keeps you signed in. In earlier versions, sign out in Sentlight's settings, sign in again at the new address, then refresh Gmail. **Extensions still using the old address can't show update reminders,** so ask those people to update.
- **"Not connected" beside Send, or a red "!" on the icon:** new emails can't be tracked. Choose **Reconnect** in Gmail, or select the icon if it has a "!", then:
  - **If Chrome is blocking access:** choose **Allow access** in Sentlight's settings. If Chrome doesn't ask you to approve it, open `chrome://extensions`, choose **Details** on Sentlight, then allow the Sentlight website under **Site access**. Keep Gmail allowed too. After an update, settings open automatically if access is blocked, but only once per version.
  - **If your sign-in has ended:** sign in again with your Sentlight email and password. Your old sign-in stays saved until you sign in again or sign out, so Gmail keeps asking before it sends an email without tracking.
  - **If Sentlight can't reach its server:** this appears after about a minute. Check your internet connection. Sentlight keeps trying and clears the warning when it reconnects, or you can choose **Try again**. This doesn't show a "!" on the icon.

  Gmail should update when you return to it or within about 30 seconds, so you don't need to refresh it. Emails already sent without tracking can't be tracked later. Version 0.9.0 could still say **Tracking on** when it wasn't connected.

## Update reminders

From version 0.8.0, the extension checks the website for updates about once an hour while Chrome is open. When one is ready, people see:

- **A red "1"** on the Sentlight icon until they update. Chrome may keep the icon in its extensions menu unless it's pinned.
- **A Chrome notification** for each new version, then every 3 days until they update. This follows their notification setting.
- **A banner in Gmail.** **Later** hides it for a day, unless a newer version is released. Important updates have a stronger message, but never block email.

Selecting the icon, the notification or **Update** opens the update steps. **Reminders don't install the update.** Versions before 0.8.0 can't show them, so everyone needs to update manually once. Website changes that don't include a new extension version don't send reminders.

## Test it before using it for real

Start with emails to another address you own:

1. Check that the tracking switch appears beside **Send**.
2. Send a tracked email with a linked word. Check that it arrives **once**, looks right, and that the link opens the correct page.
3. After at least a minute, open it from the other account. Use a different browser profile **without the extension**. Otherwise, the open is treated as your own view.
4. Check the status on the dashboard and in Gmail's **Sent** folder.
5. Send another tracked email, then choose **Undo**. Check that the original links return and the dashboard entry disappears.
6. Try Cmd+Enter or Ctrl+Enter, a reply, and an email to two addresses you own. Before the email to two addresses sends, check that **only the right addresses** are listed, then choose **Track as a group**.

If anything looks wrong, turn off the extension in `chrome://extensions`. Keep the server running so links in emails you've already sent still work.

## Add your team

1. Sign in to the dashboard as the owner, then choose **Team**.
2. Enter the person's name and email. Type a temporary password or choose **Generate**, choose a role, then choose **Add person**.
3. Copy their sign-in details and share them privately, such as through a password manager. **The temporary password is only shown once and works for 3 days.** If it's lost, choose **Reset password**.
4. Ask them to sign in to the website. They must choose their own password before they can use Sentlight, so the admin no longer knows their password.
5. After they choose a password, a three-step walkthrough explains how Sentlight works, then opens the extension install steps. It's shown once per account, until they finish or skip it. On larger screens, they can replay it with **How it works**. Once the extension is installed, they sign in to it with their email and their **new** password.

Chrome only allows one-click installs and automatic updates from the Chrome Web Store, or through a company's managed browser settings. For a larger team, consider a private Web Store listing.

**See who's using it:** admins can open **Team** to see each person's status.

| Status | Meaning |
|---|---|
| Active | Sent a tracked email in the last 7 days |
| Not active | Has sent a tracked email, but not in the last 7 days |
| Not started | Hasn't sent a tracked email yet |

Team also shows roughly when each person's extension last connected. The extension connects automatically while Chrome is running, so this doesn't count as activity. Times are shown in whole days, which change at midnight in the server's time zone. Set it with `timeZone` in `sentlight.config.json`, using a name such as `Asia/Kolkata`. It's UTC if you don't choose one. Someone who keeps checking Team could still notice roughly when a person sends their first tracked email of the day. Extension connections from before this feature was added aren't shown. Team also shows who needs to update. If someone uses several Chrome profiles, it shows the oldest version used in about the last 7 days. Versions before 0.8.0 appear as **older or unknown**. After someone updates, it can take a minute or two to change. Tell your team that admins can see this. It's also explained in the website's install steps.

| | Member | Admin | Owner |
|---|---|---|---|
| See and manage their own emails | Yes | Yes | Yes |
| See teammates' emails in Sentlight | No | No | No |
| Change the team's Never track list | No | Yes | Yes |
| See who is active | No | Yes | Yes |
| Add people, change roles, reset passwords, and turn off or delete accounts | No | Yes, except their own account and the owner's | Yes, except their own account |
| How their password is changed | **Change password** | **Change password** | Server settings |

**An admin could still get into someone's account** by resetting their password and signing in with the new one. The person's old password would stop working, but Sentlight doesn't notify them or keep an admin activity log. Only make people admins if you trust them with this access. Anyone with access to the server, its settings or its backups could also read or change the data.

**When someone leaves:**

1. Choose **Turn off access**. They're signed out everywhere immediately, and new activity on their emails isn't recorded. Their history is kept until it expires.
2. Choose **Delete** if you also want to remove their account and history now.

Links they've already sent keep working after either step. Removing access doesn't uninstall the extension. Until they turn tracking off or remove it, it will ask before each tracked email is sent. If you turn access back on, their last password works, but they need to sign in again. Reset it if anyone else might know it.

## How results are labelled

| Result | Meaning |
|---|---|
| Likely | No signs of automation were found. This isn't proof that someone read the email. |
| Possible | A privacy service, such as Apple Mail's, may have loaded the image automatically. |
| Likely automated | It happened within 10 seconds of sending, looked like a scanner, or was part of a burst of link clicks. |
| Not counted | It happened before sending, or appears to have come from you. |

Only likely and possible results affect an email's status. **No open detected doesn't mean unread**, because the image may have been blocked. The 10-second rule can also miss a genuinely fast open.

### Chrome notifications

Notifications look back 4 days, so you'll still get them after a long weekend with Chrome closed. Earlier activity stays on the website. Open and click notifications appear only for likely activity. They usually arrive within 2 minutes, including a delay of at least 35 seconds so the extension can filter out your own views. Chrome must be running to show them. Select a notification to open the dashboard.

For each email, choose **First open**, **Every open** or **All alerts off** on the dashboard. **All alerts off** also turns off link and reminder notifications for that email. **Every open** only covers opens after you choose it. Opens less than 5 minutes after the last one that could trigger an alert are grouped with it. Link clicks only alert you the first time. The extension settings have a default for new emails.

If notifications don't appear, choose **Send a test** in the extension settings. On a Mac, also check **System Settings > Notifications > Google Chrome** and turn off Focus. If more than five alerts arrive at once, four are shown and one notification sums up the rest.

### Hot leads

Sentlight marks an email as a **hot lead**, and sends a Chrome notification, when its likely activity shows one of these patterns:

| Sign | When it appears |
|---|---|
| Opened several times | The third separate read. Opens less than 5 minutes apart count as one read. A group email needs one more read for each extra person. |
| May have been forwarded | It's opened in a country it hasn't been opened in before, or on more than two devices per recipient. Updating a browser, phone or mail app doesn't count as a new device. Gmail and privacy services hide the reader's device and country, so this only works when the recipient's own mail app loads the image, such as Outlook or Thunderbird, or when someone clicks a link. Someone travelling can look the same. This only works on Cloudflare. |
| Opened again after weeks | The first likely open or click after 14 days or more of silence, counted from sending or from the last likely activity. |

Hot leads are hints, not proof. Each one alerts you once, and replaces the plain open alert for the same open. Muted emails and emails marked as replied don't count. Choose **Hot leads** on the dashboard to see them all, or turn off **Alert me about hot leads** in the extension settings to get the plain alerts instead. Versions before 0.12.0 only get the plain ones.

### Check marks in Gmail

| Check marks | Meaning |
|---|---|
| Two grey | Tracked, but no open detected |
| One blue, one grey | Possibly opened |
| Two blue | Likely opened, or a link was clicked |
| Two grey with a number | Several tracked emails match, so there isn't one clear result |

Check marks appear in the Sent list and inside opened emails you sent. Hover over them, or reach them with the Tab key, to see the recipients, the number of likely opens, and the five most recent opens and clicks. Select them to open the dashboard.

Inside an opened email, the tracking image identifies the exact message. Tracking shows who you sent the email to, **not who opened it**. If it was forwarded, someone else may have opened it. Marking a reply doesn't turn the check marks blue. Updates usually take up to a minute, and your own view may briefly look like an open until it's filtered out.

### Replies

Mark replies on the website, or open the conversation in Gmail in desktop Chrome. Sentlight marks an email as replied, and stops its reminder, when someone it was sent to:

- replies later in the same conversation, or
- sends an email that quotes it.

To avoid stopping a reminder by mistake, **it doesn't mark a reply if it isn't sure**. It ignores your own emails, people the email wasn't sent to, hidden conversations, and replies that look automatic, such as out-of-office messages. It can miss real replies, such as when Gmail hides the original email, images are blocked or a reply uses similar wording. Most of the automatic reply wording it checks for is in English. For group emails, one person's reply marks the whole email as replied.

If it's wrong, choose **Mark as not replied**. Sentlight won't automatically mark that email again. The text check happens in your browser, and **the reply's text is never sent to the server**.

### Teammates' opens and clicks

By default, Sentlight doesn't count an open or click if a teammate is viewing the email at about the same time, **even if the email was sent to them**. This only works for teammates signed in to Sentlight in Gmail on desktop Chrome, not on phones or in other browsers. A recipient's real open within 30 seconds of a teammate's view might not be counted.

Ignored activity says **a teammate** was viewing the email, but never which one. Everyone can turn this off for their own results with **Ignore teammates' opens and clicks** in the extension settings. Changes apply to earlier emails too, but don't send notifications about old opens or clicks.

### Never track lists

On the website, choose **Never track** to add an address, such as `sam@example.com`, or a domain, such as `@example.com`. Domains include their subdomains. **If anyone on the email matches either list, the whole email is sent without tracking.**

- **My list:** only you can see or change it, and it only applies to your emails.
- **Team list:** everyone can see it, but only admins can change it. It applies to everyone.

Each list can have up to 500 entries. They **only affect new emails**. To stop tracking an email you've already sent, delete its tracking history. A list can't recognise people inside a mailing list, and it doesn't replace consent where that's required. If Sentlight can't load the lists, it asks before sending.

### Group emails

When you send a tracked email to 2–50 people, including Cc and Bcc, Sentlight lists every address it found. You can choose:

- **Keep editing:** nothing is sent. Choose this if any address is wrong, such as your own From address.
- **Send without tracking:** the email is sent normally.
- **Track as a group:** everyone gets the same email, so replying to everyone works normally. The check marks turn blue after **any** likely open or click.

**Group tracking can't show who opened the email or how many people did.** Four opens could be one person opening it four times. The hover card, dashboard and notifications show results for the whole group and never say who opened the email. Bcc addresses aren't added to the email, but they're saved with your tracking history.

Contact groups can't be tracked, because Sentlight can't see everyone in them. Add each address separately instead.

To use group tracking, **update the website before the extension**. An older website refuses group emails, and the extension asks before sending them without tracking.

## Limits

- Only Gmail in desktop Chrome is supported. Emails sent from phones or other mail apps aren't tracked.
- Each tracked email can have up to 50 recipients, including Cc and Bcc. Results for emails with more than one recipient are for the whole group.
- **Replies are only detected when you open the conversation in Gmail in desktop Chrome**, and some are missed. Mark any missed replies on the website to stop reminders.
- Scheduled sends aren't supported. Turn tracking off before scheduling an email.
- Turn tracking off in plain text mode and confidential mode. They haven't been tested and may remove tracking.
- Views on your phone or in a browser without the extension may be counted as the recipient's. If the recipient opens the email within 30 seconds of your own view, that open may not be counted.
- If someone forwards a tracked email, the new recipient's activity appears under the original recipient. This can also happen when Gmail includes a hidden quote of an earlier tracked email.
- Check marks in the Sent list are matched by at least one shared recipient and the subject. If several emails match, such as replies in one conversation, you'll see a number instead of one result. An untracked email with the same recipient and subject could get the wrong check marks.
- The website and Gmail load the latest 300 sent emails, plus older ones opened, clicked or due for follow-up in the last 4 days. Other older emails don't show check marks in Gmail. On the website, choose **Load older emails**. Search and counts only include the emails loaded so far, including **Follow up**.
- Links shown as web addresses aren't tracked by default, because a different destination can look like phishing.
- Don't track password reset, sign-in or other private links. The server stores the full address of each tracked link.
- Gmail doesn't offer an official way to add these features to its page. If a Gmail update breaks them, the main selectors are at the top of `extension/content.js`. If the extension can't recognise the compose window, emails send normally without tracking.

## Privacy

Tracking rules vary by location. Some places require **consent before tracking**, and the notice added to emails may not be enough. Check the rules that apply to you and your recipients.

- **Accounts:** the server stores each person's name, email, role, access status, date added, whether they need to choose a new password, a count of recent sign-in attempts, whether their results ignore teammates' opens and clicks, their own Never track list, when they finished or skipped the walkthrough, when they last sent a tracked email, and when their extension last connected (saved at most once an hour). Admins see the tracked email and extension times only as whole days. They don't see the walkthrough time. Team members' passwords are stored only as salted scrypt hashes. The owner's email and password are kept in the server settings (or `owner-password.txt`), not the database.
- **Sign-ins:** the server stores only hashes of sign-in tokens. For each extension sign-in, it also stores the extension version and when it was last used (updated about once a day, or when the version changes). Admins can see each person's oldest recent version. Website sign-ins last up to 30 days, and extension sign-ins last up to 180 days. Changing or resetting a password ends that person's earlier sign-ins.
- **Repeated attempts:** after 10 failed sign-ins for one account in 15 minutes, new sign-ins to that account are blocked until the 15 minutes end. Existing sign-ins keep working. Someone who knows your email could cause this temporary block. The app also limits attempts by network address and across the site. It holds network addresses only in temporary memory and doesn't save them.
- **Stored for each tracked email:** the sender's account, all recipients (including Cc and Bcc), subject, tracked links, activity times, the type of mail app or service, reminder and alert settings, replies you mark or Sentlight detects, and the times you or a teammate viewed it. It doesn't record which teammate.
- **For spotting forwards:** when a recipient's own mail app or browser loads the image or follows a link, the server saves the country (from Cloudflare) and a 12-character code made from their browser details, without version numbers, and the email's ID. The code can't be turned back into browser details, and the same browser gets a different code on every email, so it can't follow anyone between emails. Neither is saved for opens through Gmail or privacy services.
- **Not stored by the app:** email text, attachments, locations more precise than a country, or browser details. IP addresses aren't saved either. Your hosting provider may keep its own access logs, which can include IP addresses and tracking URLs.
- **Kept after deletion:** link destinations stay in the database after an email's history or its sender's account is deleted, or the history expires. They're no longer connected to the email, but links already in inboxes need them to work.
- **Encryption:** the app doesn't encrypt its database. Choose a host with encrypted disks, and limit who can access the disk and its backups.
- **Extension sign-in:** the extension never saves your password. Chrome stores a sign-in token on your computer without extra encryption, and the extension doesn't give Gmail's page access to it. The token can use that person's tracking data, but can't manage the team or change passwords.
- **Signing out:** when you sign out of the extension, email details and notifications are removed from that browser. Open Gmail tabs clear within about 30 seconds. If your access is turned off, email details clear the next time the extension checks them.
- **Notifications:** they show the recipient and subject, which other people could see on a shared or locked screen. You can turn them off in the extension settings.
- **Email access:** the extension doesn't use the Gmail API or ask for your Google password. It does run on Gmail's page, where it reads the details it needs, including recipients, subjects and links. It also checks the text of possible replies for signs that they're automatic. This text stays in your browser. It sends tracking data only to your server. On the Sentlight website, it only tells the page which version is installed.

## Run the tests

Server tests:

```bash
npm --prefix server test
```

Cloudflare version, tested on Wrangler's local runtime without using your Cloudflare account:

```bash
npm --prefix server run test:cloudflare
```

Extension tests:

```bash
node test-gmail/server.js
```

Then open http://localhost:8790/mock and keep the tab visible until the tests finish. They run the real extension scripts on a mock Gmail page with stand-in Chrome features. They **don't** test the live Gmail site, Chrome's permission settings or the settings page.

## Running on another host

Use these steps only if you don't use Cloudflare. Put your name, colour and logo in `brand.json` first. The logo must be a file inside this project.

Recipients' mail apps must be able to reach the server, so a server that's only available on your computer won't work. Choose a host that supports:

- Docker, or Node 24 or later
- A public HTTPS address
- **A persistent disk.** Without one, a restart or redeploy can erase your history and **permanently break links in emails you've already sent**.

Run only one copy of the server, and keep it running all the time. If it sleeps, opens may be missed and links may load slowly.

With Docker, build the image from the project's main folder, which has the Dockerfile. With Node, run `npm start` there. Each time it starts, it builds the website with your brand and the extension for your `BASE_URL`, so your team can download the extension from the website. Attach the disk at `/data`, and make sure the container's `node` user (ID 1000) can write to it. Then set:

| Setting | Value |
|---|---|
| `BASE_URL` | The public address only, such as `https://track.example.com` |
| `OTHER_URLS` | Optional. Other addresses that reach this server, separated by commas. New emails don't use them. |
| `OWNER_EMAIL` | The owner's sign-in email. |
| `OWNER_PASSWORD` | The owner's password, 12 to 128 characters. Store it as a secret, and don't share it with the team. |
| `DATA_DIR` | The disk's folder. The Dockerfile sets this to `/data`. |
| `HOST` | `0.0.0.0` on most hosts. The Dockerfile sets this. The default, `127.0.0.1`, only accepts local connections. |
| `PORT` | Optional. Defaults to `8787`; many hosts set it for you. |
| `RETENTION_DAYS` | Optional. Days to keep history. Defaults to `180`. |
| `TIME_ZONE` | Optional. When a new day starts on the Team page, such as `Asia/Kolkata`. Defaults to `UTC`. |

If you don't set `OWNER_PASSWORD`, the server creates one and saves it as `owner-password.txt` in the data folder. If you don't set `OWNER_EMAIL`, the owner signs in as `owner@sentlight.local`. To change the owner's email or password, update the setting or file and restart the server. Only the owner is signed out.

**Using Railway:** keep the service's root directory as the main folder, and attach a volume at `/data`. Railway mounts volumes as root, so also set `RAILWAY_RUN_UID` to `0`. This runs the app as root inside its container. Turn off sleep or serverless mode. This setup hasn't been tested yet.

**Upgrading from the single-person version:** back up the data folder first, then start the new version. Existing history moves to the owner's account, and links in sent emails keep working. Update the extension too, then sign in again in its settings. Don't go back to the old version with an upgraded database, because **the old version doesn't keep accounts private**.

To check that the server is running on any host, open `/healthz` on its public address.

**Choose an address you can keep.** Links in sent emails always point to it. If you stop the server or lose the address, those links stop working. A domain you own is the safest choice. Back up the data folder regularly: either stop the server first, or use a backup method designed for SQLite.

