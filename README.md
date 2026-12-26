# Wapas

A shared lost and found board for a campus. *Wapas* (वापस) means "back" in Hindi.

**Live site:** https://om13884.github.io/wapas/

- Report a lost or found item with its name, kind, colour, description, photo, date and place
- See possible matches, with the reason for each one
- Search by keyword, kind or place
- Message the finder or owner privately, answer a proof question, and share a number only if you want to
- Edit, mark as returned or delete your reports
- Report a bad post. A moderator can hide it

## Run it

There is nothing to build. Serve the folder and open it:

```
npx http-server . -p 5174
```

Tests for matching, search and input checks: `node core.test.js`

## How it works

Plain HTML, CSS and JavaScript on GitHub Pages. There is no server to look after. Reports, accounts and messages are signed records kept on five free public [Nostr](https://github.com/nostr-protocol/nips) relays, which act as the shared database.

- **Reports are public.** Anyone can read them, so the form asks people to leave private details out.
- **Messages and phone numbers are encrypted** before they leave the browser.
- **Passwords are never stored or sent.** The account key is worked out from the username and password, so the same login works on any device. A forgotten password cannot be reset.

## Limits of version one

- Free relays do not promise to keep data forever. Each device re-sends its owner's reports when it opens the app. For a permanent record, move to Firebase or MySQL.
- Deleting a report replaces it with an empty one. A relay or a person may have kept a copy.
- There are no email or SMS notifications.

## Settings

- **A separate board:** add `?board=your-college` to the address. Each board has its own reports.
- **Moderator:** `ADMIN` at the top of `app.js` is the public ID of the moderator account.

`nostr.js` is [nostr-tools](https://github.com/nbd-wtf/nostr-tools) 2.27.0 (Unlicense).
