# STUPIDS sales notification bot

Watches the STUPIDS collections on Ethereum and sends an email for every sale, with the price:

| Collection | Contract | Emails |
|---|---|---|
| STUPIDS | `0x00c2…7f1b` | secondary sales |
| STUPIDS Redux | `0x96ba…b2E4` | auction sales (first sale) + secondary sales |

**Auction bids are not reported.** Verse keeps bids in its own system, not on Ethereum, so the bot cannot see
them. Use Verse's own notifications for bids. An auction sale appears on-chain only when the NFT is minted
to the winner; if the winner paid on Verse (for example, by card), the price shows as "not on-chain".

Example email (secondary sale):

```
Subject: STUPIDS Collection Piece Sold For 0.05 ETH

STUPIDS
Sold on secondary

Sale Price: 0.05 ETH (≈ $150)
Buyer: 0x2222…2222
Seller: 0x1111…1111
Link: https://verse.works/series/stupids-by-demon-ego/activity

Your 10% share: 0.005 ETH (≈ $15)
```

- **Your share** is `ROYALTY_PCT` (10% by default) of a secondary sale's price, shown at the bottom. It is a
  calculation, not what you were actually paid: some marketplaces do not enforce creator royalties.
- **USD** values use the current ETH price from the Chainlink ETH/USD price feed on Ethereum (no API key).
- **Price** is read from the transaction itself. It can be ETH bought on a marketplace, an accepted
  WETH offer (the full price including fees), or the average price per item when several NFTs were
  bought together.
- **Transfers without a payment** (an owner moving an NFT to another wallet) are not sales and are
  not emailed.
- A sale paid off-chain (for example, by card) is still emailed, with the price shown as "unknown".

## 1. Email setup

**Resend (recommended, works on Railway):**

1. Create a free account at <https://resend.com> and create an API key.
2. Set `RESEND_API_KEY`. Without a verified domain, Resend can only send to the email address you
   signed up with. Use that address as `MAIL_TO`.

**Gmail (only when running on your own computer; Railway blocks SMTP):**

1. Turn on 2-Step Verification for your Google account.
2. Go to <https://myaccount.google.com/apppasswords>, create an app password, and copy the 16
   characters without spaces.
3. Set `GMAIL_USER` and `GMAIL_APP_PASSWORD`.

## 2. Deploy on Railway

1. Railway → **New Project** → **Deploy from GitHub** → select this repository.
2. Under **Variables**, enter the values from `.env.example`. At minimum, set `MAIL_TO` and
   `RESEND_API_KEY`.
3. If `TEST_MAIL=true`, the bot sends a sample sale email (marked `[TEST]`, example price and addresses) on start. Once it
   arrives, set `TEST_MAIL` to `false`.
4. Recommended: add a Volume and set `STATE_FILE=/data/state.json`. With this, a redeploy continues
   from where the bot stopped and does not skip sales.

## Run on your own computer

    cp .env.example .env   # fill in the values
    npm install
    npm start

## Notes

- The bot watches from the moment it starts and does not email past sales. To start from an
  earlier point, set `START_BLOCK` to a block number.
- Every email links to the collection's activity page on Verse. To change the link, set
  `SALES_URL`.
