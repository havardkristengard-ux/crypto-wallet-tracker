/**
 * Crypto Wallet Tracker — Cloudflare Worker
 * Native balance-change alerts for public wallet addresses.
 * Supported: Ethereum, BNB Smart Chain, TRON, Bitcoin, Solana.
 *
 * Worker secrets:
 *   TELEGRAM_BOT_TOKEN
 *   TELEGRAM_USER_ID
 *
 * KV binding: CRYPTO_TRACKER_KV
 * Optional RPC overrides: ETH_RPC_URL, BSC_RPC_URL, TRON_API_URL, SOL_RPC_URL
 */
const CHAINS = {
  eth: { name: "Ethereum", symbol: "ETH" },
  bsc: { name: "BNB Smart Chain", symbol: "BNB" },
  tron: { name: "TRON", symbol: "TRX" },
  btc: { name: "Bitcoin", symbol: "BTC" },
  sol: { name: "Solana", symbol: "SOL" },
};

const SOL_TOKENS = {
  USDT: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6 },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "crypto-wallet-tracker" });
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      const update = await request.json();
      await handleTelegramUpdate(update, env);
      return new Response("ok");
    }

    return new Response("Crypto Wallet Tracker is running.", { status: 200 });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(Promise.all([checkAllWallets(env), scanSolTokenTransactions(env)]));
  },
};

async function handleTelegramUpdate(update, env) {
  const callback = update.callback_query;
  if (callback) {
    if (!env.TELEGRAM_USER_ID || String(callback.from?.id) !== String(env.TELEGRAM_USER_ID)) return;
    await answerTelegramCallback(env, callback.id);
    const chatId = callback.message?.chat?.id;
    const messageId = callback.message?.message_id;
    if (!chatId || !messageId) return;
    let body = premiumWelcome();
    if (callback.data === "home") {
      body = premiumWelcome();
    } else if (callback.data === "wallets") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◉  MY WALLETS\\n\\n" + (wallets.length ? wallets.map(w => "▰  " + w.label + "\\n" + w.address + "\\nWallet ID: " + w.id).join("\\n\\n") : "No Solana wallets added yet.\\n\\nUse /addwallet to add your first wallet.");
    } else if (callback.data === "alerts") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◈  ALERTS & MONITORING\\n\\n" + (wallets.length ? wallets.map(w => "●  " + w.label + "\\nSOL  ·  USDT  ·  USDC\\nMonitoring enabled").join("\\n\\n") : "No wallets are being monitored.");
    } else if (callback.data === "test") {
      body = "✓  TEST NOTIFICATION\\n\\nTelegram notifications are working correctly.\\n\\nYour alert channel is ready.";
    } else if (callback.data === "dashboard") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      const lines = [];
      for (const wallet of wallets) {
        const native = await getNativeBalance(wallet, env);
        const tokens = await getSolTokenBalances(wallet.address, env);
        lines.push("▰  " + wallet.label + "\\n\\n◎  SOL       " + formatAmount(Number(native)) + "\\n₮  USDT    " + formatAmount(tokens.USDT.amount) + "\\n◉  USDC    " + formatAmount(tokens.USDC.amount));
      }
      body = "▦  PORTFOLIO DASHBOARD\\n\\n" + (lines.length ? lines.join("\\n\\n────────────\\n\\n") : "No wallets added yet.\\n\\nUse /addwallet to get started.");
    }
    await editTelegramMessage(env, chatId, messageId, body, submenuKeyboard());
    return;
  }
  const msg = update.message;
  if (!msg?.text || !msg.chat?.id) return;

  // Only the configured Telegram user can control this bot.
  if (!env.TELEGRAM_USER_ID || String(msg.from?.id) !== String(env.TELEGRAM_USER_ID)) return;

  const chatId = msg.chat.id;
  const parts = msg.text.trim().split(/\s+/);
  const command = parts[0].toLowerCase();

  if (command === "/start" || command === "/help" || command === "/menu") {
    return sendTelegram(env, chatId, premiumWelcome(), mainMenuKeyboard());
  }

  if (command === "/test") {
    return sendTelegram(env, chatId,
      "✅ Testvarsel fra Crypto Wallet Tracker\nTelegram-varsler fungerer som de skal.");
  }

  if (command === "/addwallet") {
    if (!parts[1]) return sendTelegram(env, chatId, "Usage: /addwallet <address> [sol|btc|tron|eth|bsc] [name]");
    const address = parts[1];
    let chain = (parts[2] || "").toLowerCase();
    let labelParts = parts.slice(3);
    if (!chain || !CHAINS[chain]) {
      if (validAddress("sol", address)) chain = "sol";
      else if (validAddress("btc", address)) chain = "btc";
      else if (validAddress("tron", address)) chain = "tron";
      else if (validAddress("eth", address)) chain = "eth";
      else return sendTelegram(env, chatId, "I could not identify that address. Add the network: /addwallet <address> sol|btc|tron|eth|bsc");
    }
    if (!validAddress(chain, address)) return sendTelegram(env, chatId, "That address does not look valid for " + CHAINS[chain].name + ".");
    const id = crypto.randomUUID().slice(0, 8);
    const label = labelParts.join(" ") || address.slice(0, 8) + "…";
    const record = { id, chain, address, label, createdAt: new Date().toISOString() };
    await env.CRYPTO_TRACKER_KV.put("wallet:" + id, JSON.stringify(record));
    let reply = "Wallet added: " + label + " (" + CHAINS[chain].name + ")\nID: " + id;
    if (chain === "sol") {
      try {
        const balances = await getSolTokenBalances(address, env);
        await saveSolTokenBaselines(record, balances, env);
        await initializeSolTokenCursors(record, env);
        reply += "\nSolana monitoring enabled. USDT: " + formatAmount(balances.USDT.amount) + ", USDC: " + formatAmount(balances.USDC.amount);
      } catch (error) {
        reply += "\nToken setup pending; native SOL monitoring is active. Use /watchtokens " + id + " later. Error: " + (error?.message || "RPC error");
        console.error("Automatic Solana token setup failed", error?.message || error);
      }
    }
    return sendTelegram(env, chatId, reply);
  }

  if (command === "/add") {
    if (parts.length < 3 || !CHAINS[parts[1].toLowerCase()]) {
      return sendTelegram(env, chatId, "Usage: /add <eth|bsc|tron|btc|sol> <address> [label]");
    }

    const chain = parts[1].toLowerCase();
    const address = parts[2];
    if (!validAddress(chain, address)) {
      return sendTelegram(env, chatId, "Address format does not look valid for that network.");
    }

    const id = crypto.randomUUID().slice(0, 8);
    const label = parts.slice(3).join(" ") || address.slice(0, 10);
    const record = { id, chain, address, label, createdAt: new Date().toISOString() };
    await env.CRYPTO_TRACKER_KV.put("wallet:" + id, JSON.stringify(record));
    return sendTelegram(env, chatId,
      `Added ${label} (${CHAINS[chain].name}). Its current balance will be saved on the next scan.`);
  }

  if (command === "/status") {
    const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
    if (!wallets.length) return sendTelegram(env, chatId, "No Solana wallets registered. Add one with /addwallet <address> sol.");
    const lines = [];
    for (const wallet of wallets) {
      let nativeStatus = "Native balance monitoring: active";
      let tokenStatus = "Solana USDT + USDC monitoring: not enabled";
      try {
        const native = await getNativeBalance(wallet, env);
        nativeStatus = native === null ? "Native balance: unavailable" : "Native balance: " + formatAmount(Number(native)) + " " + CHAINS[wallet.chain].symbol;
      } catch (error) {
        nativeStatus = "Native balance: error (" + (error?.message || "unknown") + ")";
      }
      try {
        const balances = await getSolTokenBalances(wallet.address, env);
        const usdtCursor = await env.CRYPTO_TRACKER_KV.get("soltok-sig:" + wallet.id + ":USDT:" + wallet.address);
        const usdcCursor = await env.CRYPTO_TRACKER_KV.get("soltok-sig:" + wallet.id + ":USDC:" + wallet.address);
        tokenStatus = "USDT: " + formatAmount(balances.USDT.amount) + " (" + (usdtCursor !== null ? "initialized" : "not initialized") + ")" +
          "\nUSDC: " + formatAmount(balances.USDC.amount) + " (" + (usdcCursor !== null ? "initialized" : "not initialized") + ")";
      } catch (error) {
        tokenStatus = "Token lookup error (" + (error?.message || "unknown") + ")";
      }
      lines.push(wallet.label + " (" + wallet.chain + ")\\nID: " + wallet.id + "\\n" + nativeStatus + "\\n" + tokenStatus);
    }
    return sendTelegram(env, chatId, "WalletTracker status\\n\\n" + lines.join("\\n\\n"));
  }

  if (command === "/balance") {
    const wallets = await getWallets(env);
    const selected = parts[1] ? wallets.filter(w => w.id === parts[1]) : wallets;
    if (!selected.length) {
      return sendTelegram(env, chatId, parts[1] ? "Wallet ID not found." : "No wallets added yet. Use /add first.");
    }

    const lines = [];
    for (const wallet of selected) {
      try {
        const balance = await getNativeBalance(wallet, env);
        if (balance === null) {
          lines.push(wallet.label + ": balance unavailable");
          continue;
        }
        await env.CRYPTO_TRACKER_KV.put("balance:" + wallet.id, balance);
        lines.push(wallet.label + " (" + wallet.chain + ")\n" +
          formatAmount(Number(balance)) + " " + CHAINS[wallet.chain].symbol +
          "\nID: " + wallet.id);
      } catch (error) {
        console.error("Balance lookup failed for", wallet.id, error?.message || error);
        lines.push(wallet.label + ": lookup failed (" + (error?.message || "unknown error") + ")");
      }
    }
    return sendTelegram(env, chatId, lines.join("\n\n"));
  }

  if (command === "/watchtokens") {
    if (!parts[1]) return sendTelegram(env, chatId, "Usage: /watchtokens <wallet-id>");
    const wallet = (await getWallets(env)).find(w => w.id === parts[1] && w.chain === "sol");
    if (!wallet) return sendTelegram(env, chatId, "Solana wallet ID not found. Use /wallets.");
    try {
      const balances = await getSolTokenBalances(wallet.address, env);
      await saveSolTokenBaselines(wallet, balances, env);
      await initializeSolTokenCursors(wallet, env);
      return sendTelegram(env, chatId, "Solana token monitoring enabled for " + wallet.label +
        "\nUSDT: " + formatAmount(balances.USDT.amount) +
        "\nUSDC: " + formatAmount(balances.USDC.amount) +
        "\nSOL monitoring is active too. Token alerts start from now.");
    } catch (error) {
      console.error("Solana token setup failed", error?.message || error);
      return sendTelegram(env, chatId, "Could not initialize Solana USDT + USDC monitoring: " + (error?.message || "unknown RPC error"));
    }
  }

  if (command === "/tokens" || command === "/usdt") {
    const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
    const tracked = [];
    for (const wallet of wallets) {
      try {
        const balances = await getSolTokenBalances(wallet.address, env);
        tracked.push(wallet.label + "\nSOL: " + formatAmount(Number(await getNativeBalance(wallet, env))) +
          "\nUSDT: " + formatAmount(balances.USDT.amount) +
          "\nUSDC: " + formatAmount(balances.USDC.amount) +
          "\nWallet ID: " + wallet.id);
      } catch (error) { tracked.push(wallet.label + ": lookup failed (" + (error?.message || "unknown") + ")"); }
    }
    return sendTelegram(env, chatId, tracked.length ? tracked.join("\n\n") : "No Solana wallets registered.");
  }

  if (command === "/wallets" || command === "/list") {
    const wallets = await getWallets(env);
    if (!wallets.length) {
      return sendTelegram(env, chatId, "No wallets added yet. Use /add <chain> <address> [label].");
    }
    return sendTelegram(env, chatId,
      wallets.map(w => `${w.id} — ${w.label} (${w.chain})\n${w.address}`).join("\n\n"));
  }

  if (command === "/remove") {
    if (!parts[1]) return sendTelegram(env, chatId, "Usage: /remove <id>");
    const key = "wallet:" + parts[1];
    if (!(await env.CRYPTO_TRACKER_KV.get(key))) {
      return sendTelegram(env, chatId, "Wallet ID not found.");
    }
    await env.CRYPTO_TRACKER_KV.delete(key);
    await env.CRYPTO_TRACKER_KV.delete("balance:" + parts[1]);
    return sendTelegram(env, chatId, "Wallet removed.");
  }

  return sendTelegram(env, chatId, "Unknown command. Send /help.");
}

function validAddress(chain, address) {
  if (chain === "eth" || chain === "bsc") return /^0x[a-fA-F0-9]{40}$/.test(address);
  if (chain === "btc") return /^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address);
  if (chain === "tron") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  if (chain === "sol") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  return false;
}

async function getWallets(env) {
  const listing = await env.CRYPTO_TRACKER_KV.list({ prefix: "wallet:" });
  const wallets = [];
  for (const key of listing.keys) {
    const value = await env.CRYPTO_TRACKER_KV.get(key.name);
    if (value) wallets.push(JSON.parse(value));
  }
  return wallets;
}

async function checkAllWallets(env) {
  const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
  for (const wallet of wallets) {
    try {
      const balance = await getNativeBalance(wallet, env);
      if (balance === null) continue;

      const key = "balance:" + wallet.id;
      const previous = await env.CRYPTO_TRACKER_KV.get(key);
      await env.CRYPTO_TRACKER_KV.put(key, balance);

      // First scan establishes a baseline; subsequent scans notify on change.
      if (previous !== null && previous !== balance) {
        const delta = Number(balance) - Number(previous);
        const direction = delta > 0 ? "INCREASE" : "DECREASE";
        await sendTelegram(env, env.TELEGRAM_USER_ID,
          `${delta > 0 ? "↗  INCOMING" : "↘  OUTGOING"} SOL\n\nWallet\n${wallet.label}\n\nAmount\n${delta > 0 ? "+" : ""}${formatAmount(delta)} SOL\n\nNew balance\n${formatAmount(Number(balance))} SOL\n\nNetwork\nSolana`);
      }
    } catch (error) {
      console.error("Scan failed for", wallet.id, error?.message || error);
    }
  }
}

async function getSolTokenBalance(address, token, env) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  const result = await rpcCall(rpc, "getTokenAccountsByOwner", [address, { mint: token.mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  let raw = 0n;
  for (const account of (result.value || [])) {
    const amount = account.account?.data?.parsed?.info?.tokenAmount?.amount;
    if (amount) raw += BigInt(amount);
  }
  const rawString = raw.toString();
  return { raw: rawString, amount: Number(rawString) / (10 ** token.decimals) };
}

async function getSolTokenBalances(address, env) {
  const balances = {};
  for (const [symbol, token] of Object.entries(SOL_TOKENS)) {
    balances[symbol] = await getSolTokenBalance(address, token, env);
  }
  return balances;
}

async function getSolTokenAccounts(address, token, env) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  const result = await rpcCall(rpc, "getTokenAccountsByOwner", [address, { mint: token.mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return (result.value || []).map(item => item.pubkey);
}

async function getSolSignatures(address, env, limit = 50) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  return await rpcCall(rpc, "getSignaturesForAddress", [address, { limit, commitment: "confirmed" }]);
}

async function saveSolTokenBaselines(wallet, balances, env) {
  for (const symbol of Object.keys(SOL_TOKENS)) {
    await env.CRYPTO_TRACKER_KV.put("soltok:" + wallet.id + ":" + symbol, balances[symbol].raw);
  }
}

async function initializeSolTokenCursors(wallet, env) {
  for (const [symbol, token] of Object.entries(SOL_TOKENS)) {
    const tokenAccounts = await getSolTokenAccounts(wallet.address, token, env);
    for (const address of [wallet.address, ...tokenAccounts]) {
      const key = "soltok-sig:" + wallet.id + ":" + symbol + ":" + address;
      const signatures = await getSolSignatures(address, env, 1);
      await env.CRYPTO_TRACKER_KV.put(key, signatures.length ? signatures[0].signature : "NONE");
    }
  }
}

async function scanSolTokenTransactions(env) {
  const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
  for (const wallet of wallets) {
    for (const [symbol, token] of Object.entries(SOL_TOKENS)) {
      try {
        const tokenAccounts = await getSolTokenAccounts(wallet.address, token, env);
        const addresses = [wallet.address, ...tokenAccounts];
        for (const address of addresses) {
          const cursorKey = "soltok-sig:" + wallet.id + ":" + symbol + ":" + address;
          const cursor = await env.CRYPTO_TRACKER_KV.get(cursorKey);
          const signatures = await getSolSignatures(address, env, 50);
          // A missing cursor or NONE means this address had no history when
          // monitoring was enabled. If it now has signatures (for example, a
          // newly created associated token account), inspect them so the first
          // incoming transfer is not silently skipped.
          if (cursor === null) {
            await env.CRYPTO_TRACKER_KV.put(cursorKey, "NONE");
          }
          const unseen = [];
          for (const item of signatures) {
            if (cursor && cursor !== "NONE" && item.signature === cursor) break;
            unseen.push(item);
          }
          for (const item of unseen.reverse()) {
            if (item.err) continue;
            const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
            const tx = await rpcCall(rpc, "getTransaction", [item.signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
            if (tx?.meta) {
              const before = sumOwnedMint(tx.meta.preTokenBalances, wallet.address, token.mint);
              const after = sumOwnedMint(tx.meta.postTokenBalances, wallet.address, token.mint);
              const deltaRaw = after - before;
              const dedupeKey = "soltok-tx:" + wallet.id + ":" + item.signature;
              if (deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / (10 ** token.decimals);
                const direction = delta > 0 ? "INCOMING " : "OUTGOING ";
                await sendTelegram(env, env.TELEGRAM_USER_ID,
                  (delta > 0 ? "↗  INCOMING " : "↘  OUTGOING ") + symbol +
                  "\\n\\nWallet\\n" + wallet.label +
                  "\\n\\nAmount\\n" + (delta > 0 ? "+" : "") + formatAmount(delta) + " " + symbol +
                  "\\n\\nNetwork\\nSolana" +
                  "\\n\\nView transaction\\nhttps://solscan.io/tx/" + item.signature);
                await env.CRYPTO_TRACKER_KV.put(dedupeKey, "1");
              }
            }
          }
          if (signatures.length) await env.CRYPTO_TRACKER_KV.put(cursorKey, signatures[0].signature);
        }
        const balances = await getSolTokenBalances(wallet.address, env);
        await saveSolTokenBaselines(wallet, balances, env);
      } catch (error) {
        console.error("Solana " + symbol + " transaction scan failed", wallet.id, error?.message || error);
      }
    }
  }
}

function sumOwnedMint(entries, owner, mint) {
  let total = 0n;
  for (const entry of entries || []) {
    if (entry.mint === mint && entry.owner === owner) {
      total += BigInt(entry.uiTokenAmount?.amount || "0");
    }
  }
  return total;
}

async function getNativeBalance(wallet, env) {
  const { chain, address } = wallet;

  if (chain === "eth" || chain === "bsc") {
    if (chain === "eth") {
      const hex = await ethRpcCall(env, "eth_getBalance", [address, "latest"]);
      return (Number(BigInt(hex)) / 1e18).toString();
    }
    const rpc = env.BSC_RPC_URL || "https://bsc-rpc.publicnode.com";
    const hex = await rpcCall(rpc, "eth_getBalance", [address, "latest"]);
    return (Number(BigInt(hex)) / 1e18).toString();
  }

  if (chain === "tron") {
    const base = env.TRON_API_URL || "https://api.trongrid.io";
    const response = await fetch(base + "/v1/accounts/" + address);
    if (!response.ok) throw new Error("TRON API HTTP " + response.status);
    const data = await response.json();
    return (Number(data.data?.[0]?.balance ?? 0) / 1e6).toString();
  }

  if (chain === "btc") {
    const response = await fetch("https://mempool.space/api/address/" + address);
    if (!response.ok) throw new Error("Bitcoin API HTTP " + response.status);
    const data = await response.json();
    const sats =
      data.chain_stats.funded_txo_sum - data.chain_stats.spent_txo_sum +
      data.mempool_stats.funded_txo_sum - data.mempool_stats.spent_txo_sum;
    return (sats / 1e8).toString();
  }

  if (chain === "sol") {
    const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
    const result = await rpcCall(rpc, "getBalance", [address, { commitment: "confirmed" }]);
    return (Number(result.value) / 1e9).toString();
  }

  return null;
}

async function rpcCall(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  const data = await response.json();
  if (data.error) throw new Error(data.error.message || "RPC error");
  return data.result;
}

function premiumWelcome() {
  return "◈  LOANSCAMTRACKER\\nSMART WALLET MONITORING\\n\\nYour Solana assets. One clear overview.\\n\\n●  SYSTEM ONLINE\\nAssets monitored: SOL · USDT · USDC";
}

function mainMenuKeyboard() {
  return { inline_keyboard: [
    [{ text: "▦  Dashboard", callback_data: "dashboard" }, { text: "◉  My Wallets", callback_data: "wallets" }],
    [{ text: "◇  Alerts & Monitoring", callback_data: "alerts" }],
    [{ text: "✓  Test Notification", callback_data: "test" }]
  ] };
}

function submenuKeyboard() {
  return { inline_keyboard: [
    [{ text: "⌂  Main Menu", callback_data: "home" }]
  ] };
}

async function answerTelegramCallback(env, callbackId) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/answerCallbackQuery", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackId })
  });
}

async function editTelegramMessage(env, chatId, messageId, text, replyMarkup) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/editMessageText", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, reply_markup: replyMarkup })
  });
}

async function sendTelegram(env, chatId, text, replyMarkup) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Missing TELEGRAM_BOT_TOKEN secret");
  const payload = { chat_id: chatId, text };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!response.ok) console.error("Telegram send failed:", await response.text());
}

function formatAmount(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 8 });
}
