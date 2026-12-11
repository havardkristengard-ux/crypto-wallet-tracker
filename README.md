# Crypto Wallet Tracker

Cloudflare Worker that monitors native-coin balances for public wallet addresses and sends Telegram alerts when balances change.

## Supported networks

- Ethereum (ETH)
- BNB Smart Chain (BNB)
- TRON (TRX)
- Bitcoin (BTC)
- Solana (SOL)

This first version monitors **native-coin balances only**. It does not yet index transaction-level deposits/withdrawals or ERC-20, TRC-20, and BEP-20 token transfers.

## Telegram commands

- `/start` or `/help`
- `/add <eth|bsc|tron|btc|sol> <address> [label]`
- `/list`
- `/remove <id>`

Only the Telegram account whose numeric user ID matches `TELEGRAM_USER_ID` can control the bot.

## Cloudflare setup

1. Create a Cloudflare Worker and a KV namespace.
2. Replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.toml` with your KV namespace ID.
3. Bind the KV namespace as `CRYPTO_TRACKER_KV`.
4. Add Worker secrets:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_USER_ID`
5. Optional RPC/API overrides: `ETH_RPC_URL`, `BSC_RPC_URL`, `TRON_API_URL`, `SOL_RPC_URL`.
6. Deploy the Worker.
7. Set the Telegram webhook to `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/telegram`.

Scheduled scans run once per minute. Public endpoints can rate-limit requests; dedicated RPC URLs are recommended for heavier usage.

## Security and limitations

- Never commit bot tokens, private keys, seed phrases, or other secrets.
- The Worker reads public blockchain data only. It does not hold funds, sign transactions, or trade.
- Balance-change alerts are not transaction-level deposit/withdrawal records.
