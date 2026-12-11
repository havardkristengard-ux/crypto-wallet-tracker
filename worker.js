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

const ETH_TOKENS = {
  USDT: { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
  USDC: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
};
const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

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
    ctx.waitUntil(Promise.all([checkAllWallets(env), scanSolUsdtTransactions(env), scanEthTokenTransactions(env)]));
  },
};

async function handleTelegramUpdate(update, env) {
  const msg = update.message;
  if (!msg?.text || !msg.chat?.id) return;

  // Only the configured Telegram user can control this bot.
  if (!env.TELEGRAM_USER_ID || String(msg.from?.id) !== String(env.TELEGRAM_USER_ID)) return;

  const chatId = msg.chat.id;
  const parts = msg.text.trim().split(/\s+/);
  const command = parts[0].toLowerCase();

  if (command === "/start" || command === "/help") {
    return sendTelegram(env, chatId,
      "Crypto Wallet Tracker\n\n" +
      "/addwallet <address> [chain] [name] — add wallet\n" +
      "/wallets — show your wallets\n" +
      "/balance — show balances\n" +
      "/status — check wallets and monitoring\n" +
      "/usdt — show Solana USDT balances\n" +
      "/remove <wallet-id> — remove wallet\n\n" +
      "Supported: SOL, BTC, TRON, ETH and BNB. USDT on Solana can be enabled with /watchusdt <wallet-id>.");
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
        const usdt = await getSolUsdtBalance(address, env);
        await env.CRYPTO_TRACKER_KV.put("usdt:" + id, usdt.raw);
        await initializeSolUsdtCursors(record, env);
        reply += "\nSolana USDT monitoring enabled. Current USDT: " + formatAmount(usdt.amount);
      } catch (error) {
        reply += "\nUSDT setup pending; native SOL monitoring is active. Error: " + (error?.message || "unknown RPC error");
        console.error("Automatic USDT setup failed", error?.message || error);
      }
    }
    if (chain === "eth") {
      try {
        const balances = await initializeEthTokenMonitoring(record, env);
        reply += "\nEthereum USDT + USDC monitoring enabled. USDT: " + formatAmount(balances.USDT) + ", USDC: " + formatAmount(balances.USDC);
      } catch (error) {
        reply += "\nEthereum token setup pending. Use /watchtokens " + id + ". Error: " + (error?.message || "RPC error");
        console.error("Automatic Ethereum token setup failed", error?.message || error);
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
    const wallets = await getWallets(env);
    if (!wallets.length) return sendTelegram(env, chatId, "No wallets registered yet. Use /addwallet <address>.");
    const lines = [];
    for (const wallet of wallets) {
      let nativeStatus = "Native balance monitoring: active";
      let tokenStatus = wallet.chain === "sol" ? "Solana USDT monitoring: not enabled" : "Token monitoring: not available for this wallet";
      try {
        const native = await getNativeBalance(wallet, env);
        nativeStatus = native === null ? "Native balance: unavailable" : "Native balance: " + formatAmount(Number(native)) + " " + CHAINS[wallet.chain].symbol;
      } catch (error) {
        nativeStatus = "Native balance: error (" + (error?.message || "unknown") + ")";
      }
      if (wallet.chain === "sol") {
        const baseline = await env.CRYPTO_TRACKER_KV.get("usdt:" + wallet.id);
        if (baseline !== null) {
          try {
            const usdt = await getSolUsdtBalance(wallet.address, env);
            const cursor = await env.CRYPTO_TRACKER_KV.get("usdt-sig:" + wallet.id + ":" + wallet.address);
            tokenStatus = "USDT: " + formatAmount(usdt.amount) + " (monitoring " + (cursor !== null ? "initialized" : "not initialized") + ")";
          } catch (error) {
            tokenStatus = "USDT: lookup error (" + (error?.message || "unknown") + ")";
          }
        }
      } else if (wallet.chain === "eth") {
        const cursor = await env.CRYPTO_TRACKER_KV.get("erc20-block:" + wallet.id);
        if (cursor !== null) {
          try {
            const balances = await getEthTokenBalances(wallet.address, env);
            tokenStatus = "USDT: " + formatAmount(balances.USDT) + " | USDC: " + formatAmount(balances.USDC) + " (monitoring initialized)";
          } catch (error) {
            tokenStatus = "Ethereum token lookup error (" + (error?.message || "unknown") + ")";
          }
        } else tokenStatus = "Ethereum USDT + USDC: not initialized";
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
    const wallet = (await getWallets(env)).find(w => w.id === parts[1] && w.chain === "eth");
    if (!wallet) return sendTelegram(env, chatId, "Ethereum wallet ID not found. Use /wallets.");
    try {
      const balances = await initializeEthTokenMonitoring(wallet, env);
      return sendTelegram(env, chatId, "Ethereum USDT + USDC monitoring enabled for " + wallet.label +
        "\nUSDT: " + formatAmount(balances.USDT) + "\nUSDC: " + formatAmount(balances.USDC) +
        "\nTransaction alerts are active from now.");
    } catch (error) {
      console.error("Ethereum token setup failed", error?.message || error);
      return sendTelegram(env, chatId, "Could not initialize Ethereum token monitoring: " + (error?.message || "unknown RPC error"));
    }
  }

  if (command === "/watchusdt") {
    if (!parts[1]) return sendTelegram(env, chatId, "Usage: /watchusdt <wallet-id>");
    const wallet = (await getWallets(env)).find(w => w.id === parts[1] && w.chain === "sol");
    if (!wallet) return sendTelegram(env, chatId, "Solana wallet ID not found. Use /list.");
    try {
      const balance = await getSolUsdtBalance(wallet.address, env);
      await env.CRYPTO_TRACKER_KV.put("usdt:" + wallet.id, balance.raw);
      await initializeSolUsdtCursors(wallet, env);
      return sendTelegram(env, chatId, "USDT monitoring enabled for " + wallet.label + "\nCurrent balance: " + formatAmount(balance.amount) + " USDT\nTransaction alerts are active from now.");
    } catch (error) {
      console.error("USDT setup failed", error?.message || error);
      return sendTelegram(env, chatId, "Could not read Solana USDT balance: " + (error?.message || "unknown error"));
    }
  }

  if (command === "/usdt") {
    const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
    const tracked = [];
    for (const wallet of wallets) {
      const baseline = await env.CRYPTO_TRACKER_KV.get("usdt:" + wallet.id);
      if (baseline === null) continue;
      try {
        const balance = await getSolUsdtBalance(wallet.address, env);
        tracked.push(wallet.label + "\n" + formatAmount(balance.amount) + " USDT\nWallet ID: " + wallet.id);
      } catch (error) { tracked.push(wallet.label + ": lookup failed"); }
    }
    return sendTelegram(env, chatId, tracked.length ? tracked.join("\n\n") : "No Solana USDT wallets tracked. Use /watchusdt <wallet-id>.");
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
  const wallets = await getWallets(env);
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
          `${direction}: ${wallet.label}\n${delta > 0 ? "+" : ""}${formatAmount(delta)} ${CHAINS[wallet.chain].symbol}\nNew balance: ${formatAmount(Number(balance))} ${CHAINS[wallet.chain].symbol}`);
      }
    } catch (error) {
      console.error("Scan failed for", wallet.id, error?.message || error);
    }
  }
}

function ethAddressTopic(address) {
  return "0x" + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

const ETH_RPC_FALLBACKS = [
  "https://ethereum-rpc.publicnode.com",
  "https://eth.llamarpc.com",
  "https://1rpc.io/eth"
];

function getEthRpcUrls(env) {
  return [...new Set([env.ETH_RPC_URL, ...ETH_RPC_FALLBACKS].filter(Boolean))];
}

async function ethRpcCall(env, method, params) {
  let lastError;
  for (const rpc of getEthRpcUrls(env)) {
    try {
      return await rpcCall(rpc, method, params);
    } catch (error) {
      lastError = error;
      console.warn("Ethereum RPC endpoint failed", rpc, method, error?.message || error);
    }
  }
  throw new Error("All Ethereum RPC endpoints failed: " + (lastError?.message || "unknown RPC error"));
}

async function getEthBlockNumber(env) {
  return Number(BigInt(await ethRpcCall(env, "eth_blockNumber", [])));
}

async function getEthTokenBalances(address, env) {
  const data = "0x70a08231" + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const balances = {};
  for (const [symbol, token] of Object.entries(ETH_TOKENS)) {
    const result = await ethRpcCall(env, "eth_call", [{ to: token.address, data }, "latest"]);
    const raw = BigInt(result || "0x0");
    balances[symbol] = Number(raw) / (10 ** token.decimals);
    balances[symbol + "Raw"] = raw.toString();
  }
  return balances;
}

async function initializeEthTokenMonitoring(wallet, env) {
  const balances = await getEthTokenBalances(wallet.address, env);
  const block = await getEthBlockNumber(env);
  await env.CRYPTO_TRACKER_KV.put("erc20-block:" + wallet.id, String(block));
  for (const symbol of Object.keys(ETH_TOKENS)) {
    await env.CRYPTO_TRACKER_KV.put("erc20:" + wallet.id + ":" + symbol, balances[symbol + "Raw"]);
  }
  return balances;
}

async function scanEthTokenTransactions(env) {
  const wallets = (await getWallets(env)).filter(w => w.chain === "eth");
  for (const wallet of wallets) {
    try {
      const cursorKey = "erc20-block:" + wallet.id;
      let cursor = await env.CRYPTO_TRACKER_KV.get(cursorKey);
      if (cursor === null) {
        await initializeEthTokenMonitoring(wallet, env);
        continue;
      }
      const latest = await getEthBlockNumber(env);
      const fromBlock = Number(cursor) + 1;
      if (fromBlock > latest) continue;
      const toBlock = Math.min(latest, fromBlock + 1999);
      const walletTopic = ethAddressTopic(wallet.address);
      for (const [symbol, token] of Object.entries(ETH_TOKENS)) {
        const filters = [
          { fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16), address: token.address, topics: [ERC20_TRANSFER_TOPIC, null, walletTopic] },
          { fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16), address: token.address, topics: [ERC20_TRANSFER_TOPIC, walletTopic] }
        ];
        for (let i = 0; i < filters.length; i++) {
          const logs = await ethRpcCall(env, "eth_getLogs", [filters[i]]);
          for (const log of logs || []) {
            const dedupeKey = "erc20-tx:" + wallet.id + ":" + log.transactionHash + ":" + log.logIndex;
            if (await env.CRYPTO_TRACKER_KV.get(dedupeKey)) continue;
            const raw = BigInt(log.data || "0x0");
            if (raw === 0n) continue;
            const amount = Number(raw) / (10 ** token.decimals);
            const direction = i === 0 ? "INCOMING" : "OUTGOING";
            await sendTelegram(env, env.TELEGRAM_USER_ID,
              direction + " " + symbol + "\nWallet: " + wallet.label +
              "\nAmount: " + formatAmount(amount) + " " + symbol +
              "\nTransaction: https://etherscan.io/tx/" + log.transactionHash);
            await env.CRYPTO_TRACKER_KV.put(dedupeKey, "1");
          }
        }
        const balances = await getEthTokenBalances(wallet.address, env);
        await env.CRYPTO_TRACKER_KV.put("erc20:" + wallet.id + ":" + symbol, balances[symbol + "Raw"]);
      }
      await env.CRYPTO_TRACKER_KV.put(cursorKey, String(toBlock));
    } catch (error) {
      console.error("Ethereum token scan failed", wallet.id, error?.message || error);
    }
  }
}

async function getSolUsdtBalance(address, env) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  const mint = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const result = await rpcCall(rpc, "getTokenAccountsByOwner", [address, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  let raw = 0n;
  for (const account of (result.value || [])) {
    const amount = account.account?.data?.parsed?.info?.tokenAmount?.amount;
    if (amount) raw += BigInt(amount);
  }
  const rawString = raw.toString();
  return { raw: rawString, amount: Number(rawString) / 1e6 };
}

async function getSolUsdtTokenAccounts(address, env) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  const mint = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const result = await rpcCall(rpc, "getTokenAccountsByOwner", [address, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return (result.value || []).map(item => item.pubkey);
}

async function getSolSignatures(address, env, limit = 50) {
  const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
  return await rpcCall(rpc, "getSignaturesForAddress", [address, { limit, commitment: "confirmed" }]);
}

async function initializeSolUsdtCursors(wallet, env) {
  const tokenAccounts = await getSolUsdtTokenAccounts(wallet.address, env);
  const addresses = [wallet.address, ...tokenAccounts];
  for (const address of addresses) {
    const key = "usdt-sig:" + wallet.id + ":" + address;
    const signatures = await getSolSignatures(address, env, 1);
    if (signatures.length) await env.CRYPTO_TRACKER_KV.put(key, signatures[0].signature);
    else await env.CRYPTO_TRACKER_KV.put(key, "NONE");
  }
}

async function scanSolUsdtTransactions(env) {
  const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
  const mint = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  for (const wallet of wallets) {
    try {
      const tokenAccounts = await getSolUsdtTokenAccounts(wallet.address, env);
      const addresses = [wallet.address, ...tokenAccounts];
      for (const address of addresses) {
        const cursorKey = "usdt-sig:" + wallet.id + ":" + address;
        let cursor = await env.CRYPTO_TRACKER_KV.get(cursorKey);
        const signatures = await getSolSignatures(address, env, 50);
        if (cursor === null) {
          if (signatures.length) await env.CRYPTO_TRACKER_KV.put(cursorKey, signatures[0].signature);
          else await env.CRYPTO_TRACKER_KV.put(cursorKey, "NONE");
          continue;
        }
        if (cursor === "NONE") {
          if (signatures.length) await env.CRYPTO_TRACKER_KV.put(cursorKey, signatures[0].signature);
          continue;
        }
        const unseen = [];
        for (const item of signatures) {
          if (item.signature === cursor) break;
          unseen.push(item);
        }
        for (const item of unseen.reverse()) {
          if (!item.err) {
            const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
            const tx = await rpcCall(rpc, "getTransaction", [item.signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
            if (tx?.meta) {
              const before = sumOwnedMint(tx.meta.preTokenBalances, wallet.address, mint);
              const after = sumOwnedMint(tx.meta.postTokenBalances, wallet.address, mint);
              const deltaRaw = after - before;
              const dedupeKey = "usdt-tx:" + wallet.id + ":" + item.signature;
              if (deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / 1e6;
                const direction = delta > 0 ? "INCOMING USDT" : "OUTGOING USDT";
                const message = direction + "\nWallet: " + wallet.label +
                  "\nAmount: " + (delta > 0 ? "+" : "") + formatAmount(delta) + " USDT" +
                  "\nTransaction: https://solscan.io/tx/" + item.signature;
                await sendTelegram(env, env.TELEGRAM_USER_ID, message);
                await env.CRYPTO_TRACKER_KV.put(dedupeKey, "1");
              }
            }
          }
          await env.CRYPTO_TRACKER_KV.put(cursorKey, item.signature);
        }
      }
      const balance = await getSolUsdtBalance(wallet.address, env);
      await env.CRYPTO_TRACKER_KV.put("usdt:" + wallet.id, balance.raw);
    } catch (error) {
      console.error("Solana USDT transaction scan failed", wallet.id, error?.message || error);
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

async function sendTelegram(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Missing TELEGRAM_BOT_TOKEN secret");
  const response = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    }
  );
  if (!response.ok) console.error("Telegram send failed:", await response.text());
}

function formatAmount(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 8 });
}
