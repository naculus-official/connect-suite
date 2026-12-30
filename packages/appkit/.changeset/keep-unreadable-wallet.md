---
"@naculus/connect-appkit-react": minor
"@naculus/connect-appkit-vue": minor
---

Breaking: `useEmbeddedWallet` no longer creates or imports a wallet over a stored one that cannot be opened. It fails with `stored_wallet_unreadable` and keeps the stored record. After the user has confirmed, pass `{ overwriteUnreadable: true }`.
