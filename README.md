# ✉ Sentlight

**Your own email tracker for Gmail.** See who opened your email, clicked your link or replied, right inside Gmail. It runs on your own Cloudflare account, under your own name. No subscription, no per-seat fees, and nobody else holding your data.

[![MIT license](https://img.shields.io/badge/license-MIT-c8402a)](LICENSE)
[![Runs on Cloudflare's free plan](https://img.shields.io/badge/runs%20on-Cloudflare%20free%20plan-f38020)](#set-it-up-about-10-minutes)
[![Chrome extension for Gmail](https://img.shields.io/badge/Gmail-Chrome%20extension-5b8def)](docs/GUIDE.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hot-forward-dark.png">
  <img alt="The Sentlight dashboard. An email to a prospect is marked as a hot lead because it may have been forwarded: it was opened in Germany for the first time, after earlier opens from India." src="docs/images/hot-forward-light.png">
</picture>

<details>
<summary><b>Watch a 13-second tour</b>: compose in Gmail, send, and follow the email as it's opened, clicked and replied to</summary>
<br>
<img alt="Sending a tracked email from Gmail, then the dashboard showing it opened, clicked and replied to" src="docs/images/demo.gif">
</details>

Built by **Luvai** · More apps at **[luvai.dev](https://luvai.dev)** · If it saves you a subscription, a ⭐ helps other people find it.

---

## What you get

- **Opens, clicks and replies, live in Gmail.** Check marks in your Sent folder, and a switch beside Send to turn tracking off for any email.
- **Honest numbers.** Apple Mail and Gmail load images on their own servers, so most trackers count opens that never happened. Sentlight grades every signal as *likely*, *possible* or *automated*, and shows you the evidence.
- **Hot-lead alerts** when someone reads your email again and again, may have forwarded it, or comes back to it after weeks.
- **Follow-up reminders** when someone goes quiet.
- **Chrome notifications** the moment someone opens your email.
- **A dashboard for your whole team.** Everyone has a private account. Admins add people and see who's active, but never see anyone else's emails.
- **Your brand.** Your name, your colour and your logo, on the website and the extension.

## Why not a hosted tracker?

| | Sentlight | A typical hosted tracker |
|---|---|---|
| Price for a team of 5 | $0 on Cloudflare's free plan | Per seat. Yesware Pro is [$15 per user a month](https://www.yesware.com/plans-and-pricing), billed yearly |
| Where your data lives | Your own Cloudflare account | The vendor's servers |
| Whose name your team sees | Yours: name, colour and logo | The vendor's |
| Automated opens | Graded as likely, possible or automated, with the reason shown | Often counted as opens |
| Source code | Open, MIT licensed | Closed |

Hosted trackers do more around tracking, such as sequences and CRM sync. Sentlight does tracking, alerts and reminders well, and stays yours.

## How it works

```
 Gmail + the extension ──▶ adds a tiny image and wraps your links when you press Send
                                              │
 Your recipient opens it ──▶ their mail app loads the image from YOUR server
                                              │
 Your server (Cloudflare) ──▶ grades the signal, saves it, and tells your extension
                                              │
 You ◀── check marks in Gmail, a notification, and the full story on your dashboard
```

The server is a Cloudflare Worker with a built-in SQLite database (a Durable Object). There's nothing to babysit. A small team fits comfortably inside **Cloudflare's free plan**, which includes 100,000 database writes a day.

## Set it up (about 10 minutes)

You need [Node.js 24 or later](https://nodejs.org), Google Chrome and a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

**1. Get the code**

```bash
git clone https://github.com/luvai-052/sentlight.git
cd sentlight
npm install
```

**2. Run setup**

```bash
npm run setup
```

It asks for:

- **A name for your tracker**, such as *Acme Mail*. Your team sees this everywhere.
- **Your email**, for signing in as the admin.
- **A web address.** Use a domain you already have on Cloudflare, such as `https://track.yourcompany.com`, or leave it empty for a free `workers.dev` address. Tracked links point here forever, so pick one you can keep.
- **A button colour and a logo**, both optional.

Then it signs you in to Cloudflare in your browser, deploys everything, and asks you to choose an admin password.

**3. Sign in and add your team**

Open your address and sign in. Choose **Team** to add people, then **Get the extension** to install it in Chrome. Every teammate gets the extension from your own website, already set up for your server.

**Changed something?** Run `npm run deploy`. Your data and your tracked links stay as they are.

## Make it yours

| File | What it controls |
|---|---|
| `brand.json` | `name`, `accent` (a hex colour) and `logo` (a square PNG). Shown on the website and in the extension. |
| `sentlight.config.json` | Your address, admin email, Cloudflare account, time zone and how many days to keep history. Made by `npm run setup`, and kept out of git. |
| `release.json` | The version and notes your team sees when you publish an extension update. |

Your brand replaces the name Sentlight everywhere your team looks. A small developer tag, *Built by Luvai · More apps at luvai.dev*, stays on the sign-in page, in the corner of the dashboard and in the extension settings. Please keep it. It's how other people find this project.

There are a few easter eggs, too. We'll let you find them.

## Try it without deploying

```bash
npm run demo
```

Then open http://localhost:8788. The demo uses made-up data and saves nothing. The sign-in details are at the top of `server/demo.js`.

## Before you send tracked emails

Email tracking is regulated in some places. In the EU and the UK, for example, you may need to tell people or get their consent. **Check the rules where you and your recipients are**, and tell your team what admins can see. Sentlight only tracks emails you choose to track, and keeps their history for 180 days by default.

## More

- [Guide](docs/GUIDE.md): installing the extension, what each label means, teams, limits, privacy and tests
- Run the tests with `npm test`

## License

[MIT](LICENSE) © Luvai. Use it, change it and run it for your company. Keep the copyright notice in your copy.
