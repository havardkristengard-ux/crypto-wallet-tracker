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

    if (url.pathname === "/app") {
      return new Response(MINI_APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }

    if (url.pathname === "/api/dashboard" && request.method === "POST") {
      try {
        const { initData } = await request.json();
        const user = await validateTelegramInitData(initData, env);
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
        const data = [];
        for (const wallet of wallets) {
          if (!wallet.userLabel && (!wallet.identityCheckedAt || Date.now() - wallet.identityCheckedAt > 86400000)) {
            try {
              const openLabel = await lookupOpenSolanaLabel(wallet.address, env);
              if (openLabel) applyOpenSolanaLabel(wallet, openLabel);
              if (!openLabel && env.SOLSCAN_API_KEY) {
              const metadata = await lookupSolscanWallet(wallet.address, env);
              if (metadata) {
                wallet.externalLabel = metadata.account_label || "";
                wallet.externalTags = normalizeSolscanTags(metadata.account_tags);
                wallet.externalConfidence = (wallet.externalLabel || wallet.externalTags.length || metadata.account_domain) ? "likely" : "unknown";
                wallet.externalDomain = metadata.account_domain || "";
                wallet.externalType = metadata.account_type || "";
                wallet.ownerProgram = metadata.owner_program || "";
                wallet.accountExecutable = !!metadata.executable;
                wallet.identification = metadata._source === "account_detail" ? "solscan_detail" : ((wallet.externalLabel || wallet.externalTags.length || wallet.externalDomain || wallet.externalType) ? "solscan" : "no_metadata");
                const inferred = inferWalletCategory(metadata);
                if (inferred !== "unknown") wallet.category = inferred;
              } else {
                wallet.identification = "no_metadata";
                wallet.externalConfidence = "unknown";
              }
              }
              wallet.identityCheckedAt = Date.now();
              await env.CRYPTO_TRACKER_KV.put("wallet:" + wallet.id, JSON.stringify(wallet));
            } catch (error) { console.warn("Existing wallet identity lookup failed", wallet.id, error?.message || error); }
          }
          const [native, tokens] = await Promise.all([
            getNativeBalance(wallet, env),
            getSolTokenBalances(wallet.address, env)
          ]);
          data.push({
            id: wallet.id, label: wallet.label, address: wallet.address,
            sol: native, usdt: tokens.USDT.amount, usdc: tokens.USDC.amount,
            category: wallet.category || "unknown", identification: wallet.identification || "unverified",
            externalLabel: wallet.externalLabel || "", externalTags: wallet.externalTags || [], externalDomain: wallet.externalDomain || "",
            externalType: wallet.externalType || "", externalSource: wallet.externalSource || "", externalSourceUrl: wallet.externalSourceUrl || "", externalConfidence: wallet.externalConfidence || "", ownerProgram: wallet.ownerProgram || "", accountExecutable: !!wallet.accountExecutable
          });
        }
        const market = await getMarketPrices(env);
        const totals = data.reduce((sum, wallet) => ({
          sol: sum.sol + Number(wallet.sol || 0),
          usdt: sum.usdt + Number(wallet.usdt || 0),
          usdc: sum.usdc + Number(wallet.usdc || 0)
        }), { sol: 0, usdt: 0, usdc: 0 });
        const portfolioUsd = market.prices
          ? totals.sol * market.prices.sol + totals.usdt * market.prices.usdt + totals.usdc * market.prices.usdc
          : null;
        for (const wallet of data) wallet.solUsd = market.prices ? Number(wallet.sol || 0) * market.prices.sol : null;
        const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + user.id)) !== "off";
        return Response.json({ ok: true, wallets: data, notificationsEnabled, marketPrices: market.prices, marketSource: market.source, marketUpdatedAt: market.updatedAt, portfolioUsd });
      } catch (error) {
        console.error("Mini App dashboard error", error?.message || error);
        return Response.json({ error: "Unable to load dashboard" }, { status: 500 });
      }
    }

    if (url.pathname === "/api/manage" && request.method === "POST") {
      try {
        const { initData, action, address, label, category, walletId, enabled } = await request.json();
        const user = await validateTelegramInitData(initData, env);
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (action === "add") {
          if (!address || !validAddress("sol", address.trim())) return Response.json({ error: "Enter a valid Solana address." }, { status: 400 });
          const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
          if (wallets.some(w => w.address === address.trim())) return Response.json({ error: "This wallet is already being tracked." }, { status: 409 });
          const id = crypto.randomUUID().slice(0, 8);
          const allowedCategories = ["unknown","exchange","casino","defi","payment","personal","other"];
          const selectedCategory = allowedCategories.includes(category) ? category : "unknown";
          const record = { id, chain: "sol", address: address.trim(), label: (label || address.trim().slice(0, 8) + "…").trim().slice(0, 40), userLabel: (label || "").trim().slice(0, 40), category: selectedCategory, identification: selectedCategory === "unknown" ? "unverified" : "manual", createdAt: new Date().toISOString() };
          if (selectedCategory === "unknown") {
            try {
              const openLabel = await lookupOpenSolanaLabel(record.address, env);
              if (openLabel) applyOpenSolanaLabel(record, openLabel);
              if (!openLabel && env.SOLSCAN_API_KEY) {
              const metadata = await lookupSolscanWallet(record.address, env);
              if (metadata) {
                record.externalLabel = metadata.account_label || "";
                record.externalTags = normalizeSolscanTags(metadata.account_tags);
                record.externalDomain = metadata.account_domain || "";
                record.externalType = metadata.account_type || "";
                record.ownerProgram = metadata.owner_program || "";
                record.accountExecutable = !!metadata.executable;
                record.identification = metadata._source === "account_detail" ? "solscan_detail" : ((record.externalLabel || record.externalTags.length || record.externalDomain || record.externalType) ? "solscan" : "no_metadata");
                const inferred = inferWalletCategory(metadata);
                if (inferred !== "unknown") record.category = inferred;
                if (!record.userLabel && record.externalLabel) record.label = record.externalLabel.slice(0, 40);
              } else {
                record.identification = "no_metadata";
              }
              }
              record.identityCheckedAt = Date.now();
            } catch (error) { console.warn("Solscan wallet identification failed", error?.message || error); }
          }
          await env.CRYPTO_TRACKER_KV.put("wallet:" + id, JSON.stringify(record));
          const warnings = [];

          try {
            const balances = await getSolTokenBalances(record.address, env);
            await saveSolTokenBaselines(record, balances, env);
          } catch (error) {
            warnings.push("Token balances will initialize on the next monitoring scan.");
            console.error("Wallet token baseline initialization failed", error?.message || error);
          }
          try {
            await initializeSolTokenCursors(record, env);
          } catch (error) {
            warnings.push("Token transaction history will initialize on the next monitoring scan.");
            console.error("Wallet token cursor initialization failed", error?.message || error);
          }
          try {
            const native = await getNativeBalance(record, env);
            await env.CRYPTO_TRACKER_KV.put("balance:" + id, native);
          } catch (error) {
            warnings.push("Native balance will be fetched on the next monitoring scan.");
            console.error("Wallet native balance initialization failed", error?.message || error);
          }
          return Response.json({ ok: true, wallet: { id, label: record.label, address: record.address }, warnings });
        }
        if (action === "remove") {
          const record = await env.CRYPTO_TRACKER_KV.get("wallet:" + walletId);
          if (!record) return Response.json({ error: "Wallet not found." }, { status: 404 });
          const wallet = JSON.parse(record);
          if (wallet.chain !== "sol") return Response.json({ error: "Only Solana wallets can be managed here." }, { status: 400 });
          await env.CRYPTO_TRACKER_KV.delete("wallet:" + walletId);
          await env.CRYPTO_TRACKER_KV.delete("balance:" + walletId);
          for (const symbol of Object.keys(SOL_TOKENS)) {
            await env.CRYPTO_TRACKER_KV.delete("soltok:" + walletId + ":" + symbol);
            const prefix = "soltok-sig:" + walletId + ":" + symbol + ":";
            const keys = await env.CRYPTO_TRACKER_KV.list({ prefix });
            for (const key of keys.keys) await env.CRYPTO_TRACKER_KV.delete(key.name);
          }
          return Response.json({ ok: true });
        }
        if (action === "notifications") {
          await env.CRYPTO_TRACKER_KV.put("notifications:" + user.id, enabled ? "on" : "off");
          return Response.json({ ok: true, enabled: !!enabled });
        }
        return Response.json({ error: "Unknown action." }, { status: 400 });
      } catch (error) {
        console.error("Mini App manage error", error?.message || error);
        return Response.json({ error: error?.message || "Request failed." }, { status: 500 });
      }
    }

    if (url.pathname === "/api/activity" && request.method === "POST") {
      try {
        const { initData, walletId } = await request.json();
        const user = await validateTelegramInitData(initData, env);
        if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const wallets = (await getWallets(env)).filter(w => w.chain === "sol" && (!walletId || w.id === walletId));
        const rpc = env.SOL_RPC_URL || "https://solana-rpc.publicnode.com";
        const cutoff = Math.floor(Date.now() / 1000) - 20 * 24 * 60 * 60;
        const signatureMap = new Map();

        for (const wallet of wallets) {
          const addresses = new Set([wallet.address]);
          for (const token of Object.values(SOL_TOKENS)) {
            try {
              const tokenAccounts = await getSolTokenAccounts(wallet.address, token, env);
              for (const tokenAccount of tokenAccounts) addresses.add(tokenAccount);
            } catch (error) {
              console.warn("Activity token-account lookup failed", wallet.id, error?.message || error);
            }
          }
          for (const address of addresses) {
            let before;
            for (let page = 0; page < 5; page++) {
              const config = { limit: 100, commitment: "confirmed" };
              if (before) config.before = before;
              const batch = await rpcCall(rpc, "getSignaturesForAddress", [address, config]);
              if (!Array.isArray(batch) || batch.length === 0) break;
              let reachedCutoff = false;
              for (const item of batch) {
                if (item.blockTime && item.blockTime < cutoff) { reachedCutoff = true; continue; }
                if (!item.err) signatureMap.set(item.signature, { ...item, wallet });
              }
              before = batch[batch.length - 1].signature;
              if (reachedCutoff || batch.length < 100) break;
            }
          }
        }

        const ordered = [...signatureMap.values()].sort((a,b)=>(b.blockTime||0)-(a.blockTime||0)).slice(0,120);
        const activity = [];
        for (let offset = 0; offset < ordered.length; offset += 5) {
          const batch = ordered.slice(offset, offset + 5);
          const results = await Promise.all(batch.map(async item => {
            try {
              const wallet = item.wallet;
              const tx = await rpcCall(rpc, "getTransaction", [item.signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
              if (!tx?.meta) return null;
              const keys = tx.transaction?.message?.accountKeys || [];
              const ownerIndex = keys.findIndex(k => (typeof k === "string" ? k : k.pubkey) === wallet.address);
              let delta = ownerIndex >= 0 ? ((tx.meta.postBalances?.[ownerIndex] || 0) - (tx.meta.preBalances?.[ownerIndex] || 0)) / 1e9 : 0;
              let symbol = "SOL";
              for (const tokenSymbol of Object.keys(SOL_TOKENS)) {
                const token = SOL_TOKENS[tokenSymbol];
                const change = Number(sumOwnedMint(tx.meta.postTokenBalances, wallet.address, token.mint) - sumOwnedMint(tx.meta.preTokenBalances, wallet.address, token.mint)) / (10 ** token.decimals);
                if (change !== 0) { delta = change; symbol = tokenSymbol; break; }
              }
              if (delta === 0) return null;
              return { wallet: wallet.label, walletId: wallet.id, signature: item.signature, timestamp: item.blockTime || null, amount: Math.abs(delta), symbol, direction: delta > 0 ? "incoming" : "outgoing", url: "https://solscan.io/tx/" + item.signature };
            } catch (error) {
              console.warn("Activity transaction lookup failed", item.signature, error?.message || error);
              return null;
            }
          }));
          activity.push(...results.filter(Boolean));
        }
        activity.sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));
        return Response.json({ ok: true, activity, windowDays: 20, truncated: signatureMap.size > 120 });
      } catch (error) {
        console.error("Mini App activity error", error?.message || error);
        return Response.json({ error: "Unable to load transactions: " + (error?.message || "RPC request failed") }, { status: 502 });
      }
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

const MINI_APP_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#080d18"><title>LoanScamTracker</title>
<script src="https://telegram.org/js/telegram-web-app.js?65"></script>
<style>
:root{color-scheme:dark;--bg:#080d18;--panel:#111c2e;--panel2:#172944;--line:#26364d;--muted:#91a3bd;--text:#f4f7fc;--blue:#60a5fa;--green:#34d399;--red:#fb7185}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:calc(env(safe-area-inset-top) + 17px) 16px calc(env(safe-area-inset-bottom) + 92px)}
header{display:flex;align-items:center;gap:11px;margin:5px 0 24px}.logo{width:43px;height:43px;border-radius:14px;background:linear-gradient(145deg,#1e416b,#13223a);display:grid;place-items:center;color:var(--blue);font-size:23px}.brand{font-weight:750;font-size:17px}.sub{font-size:10px;letter-spacing:1.5px;color:var(--muted);margin-top:4px}.status{margin-left:auto;color:var(--green);font-size:10px;font-weight:700;background:#0e2a29;padding:7px 9px;border-radius:20px}
h1{font-size:12px;color:var(--muted);letter-spacing:1.4px;font-weight:700;margin:0 0 12px}.hero{background:linear-gradient(145deg,#172944,#101a2b);border:1px solid #263a56;border-radius:21px;padding:20px;margin-bottom:20px}.big{font-size:28px;font-weight:750;letter-spacing:-.8px;margin:10px 0}.hint{color:var(--green);font-size:12px}.assets,.card{background:var(--panel);border:1px solid var(--line);border-radius:19px;padding:8px 16px;margin-bottom:15px}.asset{display:flex;align-items:center;padding:13px 0;border-bottom:1px solid #202e43}.asset:last-child{border:0}.coin{width:34px;height:34px;border-radius:50%;background:#1b2c45;display:grid;place-items:center;color:var(--blue);font-weight:800;margin-right:11px}.coin.sol{color:#a5b4fc}.coin.usdt{color:#34d399}.coin.usdc{color:#60a5fa}.coinname{font-size:13px;font-weight:650}.ticker{font-size:10px;color:var(--muted);margin-top:3px}.amount{margin-left:auto;font-size:13px;font-weight:650;font-variant-numeric:tabular-nums}.sectionhead{display:flex;justify-content:space-between;align-items:center;margin:22px 0 11px}.sectionhead h2{font-size:12px;letter-spacing:1.2px;color:var(--muted);margin:0}.btn{border:1px solid var(--line);background:#17263b;color:var(--text);border-radius:11px;padding:10px 12px;font-size:12px;font-weight:650}.btn.primary{background:#1d4b7d;border-color:#285d91}.btn.danger{background:#351b2a;border-color:#713047;color:#fda4af}.btn.full{width:100%;margin-top:10px}.wallet{background:var(--panel);border:1px solid var(--line);border-radius:17px;padding:15px;margin-bottom:10px}.walletrow{display:flex;justify-content:space-between;align-items:center;gap:8px}.walletname{font-size:14px;font-weight:700}.address{font-size:11px;color:var(--muted);margin-top:7px;word-break:break-all}.walletbalances{display:flex;gap:17px;margin-top:13px;flex-wrap:wrap}.walletbalances span{font-size:10px;color:var(--muted)}.walletbalances b{display:block;color:var(--text);font-size:12px;margin-top:4px}.empty,.loading{color:var(--muted);font-size:13px;padding:22px;text-align:center}.error{color:#fda4af;font-size:12px;padding:12px 0}.field{width:100%;background:#0c1524;border:1px solid var(--line);border-radius:12px;padding:13px;color:var(--text);font-size:14px;margin:6px 0 12px;outline:none}.field:focus{border-color:var(--blue)}label{font-size:11px;color:var(--muted);font-weight:650}.form{background:var(--panel);border:1px solid var(--line);border-radius:17px;padding:16px;margin-bottom:15px}.wallet-summary{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:12px 0 16px}.wallet-summary>div{background:#111d30;border:1px solid #263a56;border-radius:13px;padding:12px 10px;min-width:0}.wallet-summary span{display:block;color:#8da2bd;font-size:9px;font-weight:800;letter-spacing:1px}.wallet-summary b{display:block;font-size:16px;margin-top:6px}.wallet-add{background:#111c2e;border:1px solid #26364d;border-radius:16px;margin-bottom:16px;overflow:hidden}.wallet-add-toggle{width:100%;display:flex;align-items:center;justify-content:space-between;text-align:left;padding:15px;background:transparent;border:0;color:#f4f7fc;font:inherit}.wallet-add-toggle b{display:block;font-size:14px}.wallet-add-toggle small{display:block;color:#91a3bd;font-size:11px;margin-top:4px}.wallet-add-body{padding:0 15px 15px}.wallet-add-body.collapsed{display:none}.wallet-directory-tools{margin:14px 0}.wallet-directory-tools .field{margin:0}.wallet-directory-meta{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:8px;color:#91a3bd;font-size:11px}.wallet-directory-meta select{width:auto;max-width:175px;padding:9px;font-size:11px;margin:0}.managed-category{display:inline-flex;margin-top:7px;padding:4px 8px;border-radius:8px;background:#172944;color:#9bb6d8;font-size:10px;font-weight:700;letter-spacing:.2px}.managed-wallet{background:#111c2e;border:1px solid #26364d;border-radius:16px;padding:14px;margin-bottom:10px}.managed-top{display:flex;justify-content:space-between;align-items:center;gap:8px}.managed-title{font-size:14px;font-weight:750;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.managed-actions{display:flex;gap:6px;flex-shrink:0}.managed-address{font-size:10px;color:#91a3bd;margin-top:9px;overflow-wrap:anywhere;line-height:1.5}.managed-balance-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:13px;padding-top:12px;border-top:1px solid #26364d}.managed-balance-grid span{font-size:10px;color:#91a3bd}.managed-balance-grid b{display:block;color:#f4f7fc;font-size:12px;margin-top:4px;overflow-wrap:anywhere}.managed-wallet .btn{padding:8px 10px;font-size:11px}.wallet-copy{background:#17263b;border:1px solid #26364d;color:#91a3bd;border-radius:9px;padding:7px 9px;font-size:10px}.activity-tools{display:grid;gap:10px;margin:14px 0 18px}.activity-filters{display:grid;grid-template-columns:1fr 1fr;gap:8px}.activity-tools .field{width:100%;min-width:0;background:#111d30;color:#eef4ff;border:1px solid #263a56;border-radius:12px;padding:13px;font:inherit}.activity-group{margin:18px 0}.activity-date{font-size:12px;font-weight:800;letter-spacing:1.5px;color:#8da2bd;margin:0 4px 8px;text-transform:uppercase}.activity-list{background:#111d30;border:1px solid #263a56;border-radius:16px;overflow:hidden}.activity-row{display:grid;grid-template-columns:34px minmax(0,1fr) auto;align-items:center;gap:10px;padding:13px 12px;border-bottom:1px solid #24344b;text-decoration:none;color:#eef4ff}.activity-row:last-child{border-bottom:0}.activity-icon{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-size:17px;font-weight:800}.activity-icon.in{background:#0d3b34;color:#27d6a0}.activity-icon.out{background:#40202e;color:#ff7188}.activity-main{min-width:0}.activity-wallet{font-size:13px;font-weight:750;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.activity-meta{font-size:11px;color:#8da2bd;margin-top:4px}.activity-value{font-size:13px;font-weight:800;white-space:nowrap;text-align:right}.activity-value.in{color:#27d6a0}.activity-value.out{color:#ff7188}@media(min-width:600px){.activity-filters{grid-template-columns:1.3fr 1fr 1fr}}.tx{display:flex;gap:11px;align-items:center;background:var(--panel);border:1px solid var(--line);border-radius:15px;padding:13px;margin-bottom:9px;text-decoration:none;color:var(--text)}.txicon{width:35px;height:35px;border-radius:50%;display:grid;place-items:center;background:#12352f;color:var(--green);font-size:18px}.txicon.out{background:#3a1e2b;color:var(--red)}.txmain{min-width:0;flex:1}.txname{font-size:12px;font-weight:700}.txmeta{font-size:10px;color:var(--muted);margin-top:4px}.txamount{font-size:12px;font-weight:700;white-space:nowrap}.in{color:var(--green)}.out{color:var(--red)}
.page{display:none}.page.active{display:block}nav{position:fixed;bottom:0;left:0;right:0;padding:9px 8px calc(env(safe-area-inset-bottom) + 8px);background:#0d1523ed;border-top:1px solid var(--line);display:grid;grid-template-columns:repeat(5,1fr);backdrop-filter:blur(16px)}nav button{border:0;background:none;color:#8193ad;font-size:9px;padding:6px 1px}nav button.active{color:var(--blue)}nav i{display:block;font-style:normal;font-size:19px;margin-bottom:4px}.toggle{accent-color:#60a5fa;width:19px;height:19px}.settingrow{display:flex;align-items:center;justify-content:space-between;padding:14px 0;border-bottom:1px solid #202e43}.settingrow:last-child{border:0}.muted{color:var(--muted);font-size:11px;line-height:1.5}
</style></head><body>
<header><div class="logo">◈</div><div><div class="brand">LoanScamTracker</div><div class="sub">SMART WALLET MONITORING</div></div><div class="status">● LIVE</div></header>
<section id="dashboard" class="page active">
<div class="hero"><h1>PORTFOLIO VALUE</h1><div class="big" id="portfolioUsd">Loading…</div><div class="hint" id="portfolioHint">Balances updating securely</div><div class="muted" id="portfolioNative" style="margin-top:9px">—</div></div>
<h1>ASSETS</h1><div class="assets">
<div class="asset"><div class="coin sol">S</div><div><div class="coinname">Solana</div><div class="ticker">SOL</div></div><div class="amount" id="sol">—</div></div>
<div class="asset"><div class="coin usdt">₮</div><div><div class="coinname">Tether</div><div class="ticker">USDT</div></div><div class="amount" id="usdt">—</div></div>
<div class="asset"><div class="coin usdc">$</div><div><div class="coinname">USD Coin</div><div class="ticker">USDC</div></div><div class="amount" id="usdc">—</div></div></div>
<div class="sectionhead"><h2>YOUR WALLETS</h2><button class="btn" data-refresh="dashboard">↻ Refresh</button></div><div id="dashboardWallets" class="loading">Loading wallets…</div>
</section>
<section id="wallets" class="page">
<div class="sectionhead"><div><h2>WALLET DIRECTORY</h2><div class="muted" id="walletCount">Loading tracked wallets…</div></div><button class="btn" data-refresh="wallets">↻ Refresh</button></div>
<div class="wallet-summary"><div><span>TRACKED WALLETS</span><b id="trackedCount">0</b></div><div><span>NETWORK</span><b>Solana</b></div><div><span>ASSETS</span><b>3</b></div></div>
<div class="wallet-add">
<button class="wallet-add-toggle" id="toggleAddWallet" aria-expanded="true"><span><b>＋ Add wallet</b><small>Track a public Solana address</small></span><span id="addChevron">−</span></button>
<div id="walletAddForm" class="wallet-add-body"><label for="newAddress">PUBLIC WALLET ADDRESS</label><input id="newAddress" class="field" placeholder="Paste Solana address" autocomplete="off" autocapitalize="off" spellcheck="false"><label for="newLabel">WALLET LABEL</label><input id="newLabel" class="field" placeholder="e.g. Stake · Binance · Treasury" maxlength="40"><label for="newCategory">WALLET CATEGORY</label><select id="newCategory" class="field"><option value="unknown">Auto / Unknown</option><option value="exchange">Exchange</option><option value="casino">Casino / Gambling</option><option value="defi">DeFi / Protocol</option><option value="payment">Payment Provider</option><option value="personal">Personal Wallet</option><option value="other">Other</option></select><div class="muted">Choose a category manually when the address is not verified automatically.</div><button id="addWalletButton" class="btn primary full">Add to watchlist</button><div id="addMessage" class="muted"></div></div></div>
<div class="wallet-directory-tools"><input id="walletSearch" class="field" type="search" placeholder="Search by label or wallet address"><div class="wallet-directory-meta"><span id="walletResults">All wallets</span><select id="walletSort" class="field"><option value="name">Sort: Name</option><option value="sol">Sort: SOL balance</option><option value="usdt">Sort: USDT balance</option><option value="usdc">Sort: USDC balance</option></select></div></div>
<div id="managedWallets" class="loading">Loading wallets…</div></section>
<section id="walletDetail" class="page"><div class="sectionhead"><h2>WALLET DETAILS</h2><button class="btn" id="backToWallets">← Wallets</button></div><div id="walletDetailCard"></div><div class="sectionhead"><h2>WALLET TRANSACTIONS</h2><button class="btn" id="refreshWalletActivity">↻ Refresh</button></div><div id="walletActivity" class="loading">Select a wallet to view activity.</div></section>
<section id="activity" class="page">
<div class="sectionhead"><div><h2>TRANSACTION ACTIVITY</h2><div class="muted" id="activityCount">All tracked wallets</div></div><button class="btn" data-refresh="activity">↻ Refresh</button></div>
<div class="activity-tools">
<input id="activitySearch" class="field" type="search" placeholder="Search wallet name or address">
<div class="activity-filters">
<select id="activityWallet" class="field"><option value="all">All wallets</option></select>
<select id="activityDirection" class="field"><option value="all">All activity</option><option value="incoming">Deposits</option><option value="outgoing">Withdrawals</option></select>
<select id="activityAsset" class="field"><option value="all">All assets</option><option value="SOL">SOL</option><option value="USDT">USDT</option><option value="USDC">USDC</option></select>
</div></div>
<div id="activityList" class="loading">Loading transactions…</div></section>
<section id="alerts" class="page"><h1>ALERT PREFERENCES</h1><div class="card"><div class="settingrow"><div><div class="walletname">Transaction notifications</div><div class="muted">Receive incoming and outgoing transfer alerts in Telegram.</div></div><input id="notifyToggle" class="toggle" type="checkbox" checked></div><div class="muted" id="notifyStatus">Notifications are enabled.</div></div></section>
<section id="settings" class="page"><h1>SETTINGS</h1><div class="card"><div class="settingrow"><div><div class="walletname">Network</div><div class="muted">Solana Mainnet</div></div><span class="hint">ACTIVE</span></div><div class="settingrow"><div><div class="walletname">Monitored assets</div><div class="muted">SOL · USDT · USDC</div></div></div><div class="settingrow"><div><div class="walletname">Refresh interval</div><div class="muted">60 seconds</div></div></div><div class="settingrow"><div><div class="walletname">Security</div><div class="muted">Telegram account verification</div></div><span class="hint">ON</span></div></div></section>
<nav><button class="active" data-page="dashboard"><i>▦</i>Home</button><button data-page="wallets"><i>◉</i>Wallets</button><button data-page="activity"><i>⇄</i>Activity</button><button data-page="alerts"><i>♧</i>Alerts</button><button data-page="settings"><i>⚙</i>Settings</button></nav>
<script>
"use strict";
const tg=window.Telegram&&window.Telegram.WebApp;
if(tg){tg.ready();tg.expand();if(tg.setHeaderColor)tg.setHeaderColor("#080d18");if(tg.setBackgroundColor)tg.setBackgroundColor("#080d18");}
const initData=tg&&tg.initData?tg.initData:"";
let currentWallets=[];
const fmt=n=>Number(n||0).toLocaleString("en-US",{maximumFractionDigits:8});
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
async function api(path,payload){const response=await fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(Object.assign({},payload||{},{initData:initData}))});let data;try{data=await response.json();}catch(_){throw new Error("Server returned an invalid response.");}if(!response.ok)throw new Error(data.error||("Request failed ("+response.status+")"));return data;}
function walletMarkup(w,manage){const status=w.externalConfidence||"unknown";const usd=w.solUsd!==null&&w.solUsd!==undefined?' · 
function managedWalletMarkup(w){const categoryLabels={unknown:"Unverified",exchange:"Exchange",casino:"Casino / Gambling",defi:"DeFi / Protocol",payment:"Payment Provider",personal:"Personal Wallet",other:"Other"};const source=w.identification==="open_labels"?"Public verified source":w.identification==="solscan"?"Solscan data":w.identification==="manual"?"Manual":w.identification==="no_metadata"?"No Solscan metadata":w.identification==="solscan_detail"?"Solscan account detail":"Not identified";const confidence=w.externalConfidence||"unknown";const usd=w.solUsd!==null&&w.solUsd!==undefined?' · 
function renderManagedWallets(){const query=document.getElementById("walletSearch").value.trim().toLowerCase();const sort=document.getElementById("walletSort").value;let list=currentWallets.filter(w=>(w.label+" "+w.address).toLowerCase().includes(query));list.sort((a,b)=>sort==="name"?a.label.localeCompare(b.label):Number(b[sort]||0)-Number(a[sort]||0));document.getElementById("walletResults").textContent=list.length+" of "+currentWallets.length+" wallets";document.getElementById("managedWallets").innerHTML=list.map(managedWalletMarkup).join("")||'<div class="empty">No wallets match your search.</div>';}
async function loadDashboard(){
 const dashboardEl=document.getElementById("dashboardWallets"),managedEl=document.getElementById("managedWallets");
 dashboardEl.textContent="Loading wallets…";managedEl.textContent="Loading wallets…";
 try{
  if(!initData)throw new Error("Telegram did not provide login data. Close this window and open the app using the bot menu button.");
  const data=await api("/api/dashboard");currentWallets=data.wallets||[];
  const sum=k=>currentWallets.reduce((s,w)=>s+Number(w[k]||0),0),sol=sum("sol"),usdt=sum("usdt"),usdc=sum("usdc");
  document.getElementById("sol").textContent=fmt(sol)+" SOL";document.getElementById("usdt").textContent=fmt(usdt)+" USDT";document.getElementById("usdc").textContent=fmt(usdc)+" USDC";
  document.getElementById("portfolioNative").textContent=fmt(sol)+" SOL · "+fmt(usdt)+" USDT · "+fmt(usdc)+" USDC";
  const cards=currentWallets.map(w=>walletMarkup(w,false)).join("");
  dashboardEl.innerHTML=cards||'<div class="empty">No wallets added yet. Open Wallets to add one.</div>';
  document.getElementById("walletCount").textContent=currentWallets.length+" tracked addresses";
  document.getElementById("trackedCount").textContent=currentWallets.length;
  renderManagedWallets();
  if(data.portfolioUsd!==null && Number.isFinite(Number(data.portfolioUsd))){
   document.getElementById("portfolioUsd").textContent="$"+Number(data.portfolioUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
   document.getElementById("portfolioHint").textContent="Estimated value · "+(data.marketSource||"Market price");
  }else{
   document.getElementById("portfolioUsd").textContent="USD value unavailable";
   document.getElementById("portfolioHint").textContent="Live price providers are temporarily unavailable.";
  }
 }catch(e){const message=esc(e.message||"Unable to load wallet data.");dashboardEl.innerHTML='<div class="error">'+message+'</div>';managedEl.innerHTML='<div class="error">'+message+'</div>';document.getElementById("walletCount").textContent="Unable to load wallet directory";document.getElementById("portfolioUsd").textContent="Unavailable";document.getElementById("portfolioHint").textContent="Wallet service connection failed.";}
}
async function addWallet(){const address=document.getElementById("newAddress").value.trim(),label=document.getElementById("newLabel").value.trim(),category=document.getElementById("newCategory").value,msg=document.getElementById("addMessage");msg.textContent="Adding wallet…";try{const result=await api("/api/manage",{action:"add",address:address,label:label,category:category});document.getElementById("newAddress").value="";document.getElementById("newLabel").value="";document.getElementById("newCategory").value="unknown";msg.textContent=result.warnings&&result.warnings.length?"Wallet added. "+result.warnings.join(" "):"Wallet added and monitoring initialized.";await loadDashboard();}catch(e){msg.textContent=e.message;}}
async function removeWallet(id){if(!window.confirm("Remove this wallet from tracking?"))return;try{await api("/api/manage",{action:"remove",walletId:id});await loadDashboard();}catch(e){window.alert(e.message);}}
let allActivity=[];
function renderActivity(){
 const query=document.getElementById("activitySearch").value.trim().toLowerCase();
 const walletId=document.getElementById("activityWallet").value;
 const direction=document.getElementById("activityDirection").value;
 const asset=document.getElementById("activityAsset").value;
 const filtered=allActivity.filter(t=>{
  const wallet=currentWallets.find(w=>w.id===t.walletId);
  const searchable=(t.wallet+" "+(wallet?wallet.address:"")).toLowerCase();
  return (!query||searchable.includes(query))&&(walletId==="all"||t.walletId===walletId)&&(direction==="all"||t.direction===direction)&&(asset==="all"||t.symbol===asset);
 });
 document.getElementById("activityCount").textContent=filtered.length+" transactions · "+(walletId==="all"?"All wallets":(currentWallets.find(w=>w.id===walletId)?.label||"Selected wallet"));
 const groups={};
 filtered.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});
 const html=Object.entries(groups).map(([date,items])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+items.map(t=>'<a class="activity-row" href="'+esc(t.url)+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.wallet)+' · '+esc(t.symbol)+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");
 document.getElementById("activityList").innerHTML=html||'<div class="empty">No transactions match these filters.</div>';
}
async function loadActivity(){
 const el=document.getElementById("activityList");el.textContent="Loading transactions…";
 try{
  const d=await api("/api/activity");allActivity=d.activity||[];
  const select=document.getElementById("activityWallet"),previous=select.value||"all";
  select.innerHTML='<option value="all">All wallets</option>'+currentWallets.map(w=>'<option value="'+esc(w.id)+'">'+esc(w.label)+'</option>').join("");
  select.value=currentWallets.some(w=>w.id===previous)?previous:"all";
  renderActivity();
 }catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}
}
function activityMarkup(items){if(!items.length)return '<div class="empty">No transactions found for this wallet.</div>';const groups={};items.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});return Object.entries(groups).map(([date,rows])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+rows.map(t=>'<a class="activity-row" href="'+esc(t.url||"#")+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.symbol||"Transfer")+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");}
async function openWalletDetails(id){const w=currentWallets.find(x=>x.id===id);if(!w)return;document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="walletDetail"));document.querySelectorAll("nav button").forEach(b=>b.classList.remove("active"));document.getElementById("walletDetailCard").innerHTML=walletMarkup(w,false)+'<div class="muted">Solana Mainnet · Monitoring enabled</div>';const el=document.getElementById("walletActivity");el.textContent="Loading wallet transactions…";try{const d=await api("/api/activity",{walletId:id});el.innerHTML=activityMarkup(d.activity||[]);}catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}}

async function saveNotifications(){const toggle=document.getElementById("notifyToggle"),enabled=toggle.checked;try{await api("/api/manage",{action:"notifications",enabled:enabled});document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(e){document.getElementById("notifyStatus").textContent=e.message;toggle.checked=!enabled;}}
async function loadNotificationSetting(){try{const d=await api("/api/dashboard"),enabled=d.notificationsEnabled!==false;document.getElementById("notifyToggle").checked=enabled;document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(_){}}
["activitySearch","activityWallet","activityDirection","activityAsset"].forEach(id=>{const el=document.getElementById(id);el.addEventListener(id==="activitySearch"?"input":"change",renderActivity);});
document.querySelectorAll("nav button").forEach(button=>button.addEventListener("click",()=>{document.querySelectorAll("nav button").forEach(x=>x.classList.toggle("active",x===button));document.querySelectorAll(".page").forEach(x=>x.classList.toggle("active",x.id===button.dataset.page));if(button.dataset.page==="activity")loadActivity();if(button.dataset.page==="wallets")loadDashboard();}));
document.addEventListener("click",event=>{const copy=event.target.closest("[data-copy]");if(copy){const address=copy.dataset.copy;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(address).then(()=>{copy.textContent="Copied";setTimeout(()=>copy.textContent="Copy address",1400);}).catch(()=>window.prompt("Copy wallet address",address));}else{window.prompt("Copy wallet address",address);}return;}const remove=event.target.closest("[data-remove]");if(remove){removeWallet(remove.dataset.remove);return;}const wallet=event.target.closest("[data-wallet]");if(wallet){openWalletDetails(wallet.dataset.wallet);return;}const refresh=event.target.closest("[data-refresh]");if(refresh){if(refresh.dataset.refresh==="activity")loadActivity();else loadDashboard();}});
document.getElementById("backToWallets").addEventListener("click",()=>{document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="wallets"));document.querySelectorAll("nav button").forEach(b=>b.classList.toggle("active",b.dataset.page==="wallets"));});
document.getElementById("refreshWalletActivity").addEventListener("click",()=>{const active=document.getElementById("walletDetailCard").querySelector("[data-wallet]");if(active)openWalletDetails(active.dataset.wallet);});
document.getElementById("walletSearch").addEventListener("input",renderManagedWallets);
document.getElementById("walletSort").addEventListener("change",renderManagedWallets);
document.getElementById("toggleAddWallet").addEventListener("click",()=>{const body=document.getElementById("walletAddForm"),collapsed=body.classList.toggle("collapsed");document.getElementById("toggleAddWallet").setAttribute("aria-expanded",String(!collapsed));document.getElementById("addChevron").textContent=collapsed?"+":"−";});
document.getElementById("addWalletButton").addEventListener("click",addWallet);
document.getElementById("notifyToggle").addEventListener("change",saveNotifications);
window.addEventListener("error",event=>{const el=document.getElementById("dashboardWallets");if(el)el.innerHTML='<div class="error">App error: '+esc(event.message)+'</div>';});
loadDashboard();loadNotificationSetting();setInterval(loadDashboard,60000);
</script></body></html>`; 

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
      body = "◉  MY WALLETS\n\n" + (wallets.length ? wallets.map(w => "▰  " + w.label + "\n" + w.address + "\nWallet ID: " + w.id).join("\n\n") : "No Solana wallets added yet.\n\nUse /addwallet to add your first wallet.");
    } else if (callback.data === "alerts") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◈  ALERTS & MONITORING\n\n" + (wallets.length ? wallets.map(w => "●  " + w.label + "\nSOL  ·  USDT  ·  USDC\nMonitoring enabled").join("\n\n") : "No wallets are being monitored.");
    } else if (callback.data === "test") {
      body = "✓  TEST NOTIFICATION\n\nTelegram notifications are working correctly.\n\nYour alert channel is ready.";
    } else if (callback.data === "dashboard") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      const lines = [];
      for (const wallet of wallets) {
        const native = await getNativeBalance(wallet, env);
        const tokens = await getSolTokenBalances(wallet.address, env);
        lines.push("▰  " + wallet.label + "\n\n◎  SOL       " + formatAmount(Number(native)) + "\n₮  USDT    " + formatAmount(tokens.USDT.amount) + "\n◉  USDC    " + formatAmount(tokens.USDC.amount));
      }
      body = "▦  PORTFOLIO DASHBOARD\n\n" + (lines.length ? lines.join("\n\n────────────\n\n") : "No wallets added yet.\n\nUse /addwallet to get started.");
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
    await setTelegramMiniAppMenu(env, chatId);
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
      lines.push(wallet.label + " (" + wallet.chain + ")\nID: " + wallet.id + "\n" + nativeStatus + "\n" + tokenStatus);
    }
    return sendTelegram(env, chatId, "WalletTracker status\n\n" + lines.join("\n\n"));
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
      const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
      if (notificationsEnabled && previous !== null && previous !== balance) {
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
              const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
              if (notificationsEnabled && deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / (10 ** token.decimals);
                const direction = delta > 0 ? "INCOMING " : "OUTGOING ";
                await sendTelegram(env, env.TELEGRAM_USER_ID,
                  (delta > 0 ? "↗  INCOMING " : "↘  OUTGOING ") + symbol +
                  "\n\nWallet\n" + wallet.label +
                  "\n\nAmount\n" + (delta > 0 ? "+" : "") + formatAmount(delta) + " " + symbol +
                  "\n\nNetwork\nSolana" +
                  "\n\nView transaction\nhttps://solscan.io/tx/" + item.signature);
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

async function getMarketPrices(env) {
  const cacheKey = "market-prices:sol-usdt-usdc";
  const now = Date.now();
  const cachedRaw = await env.CRYPTO_TRACKER_KV.get(cacheKey);
  let cached = null;
  try { cached = cachedRaw ? JSON.parse(cachedRaw) : null; } catch {}
  if (cached && now - cached.updatedAt < 60000) {
    return { prices: cached.prices, source: cached.source + " (cached)", updatedAt: cached.updatedAt };
  }

  const requestJson = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { "accept": "application/json" } });
      if (!response.ok) throw new Error("Price provider HTTP " + response.status);
      return await response.json();
    } finally { clearTimeout(timer); }
  };

  try {
    const data = await requestJson("https://api.coingecko.com/api/v3/simple/price?ids=solana,tether,usd-coin&vs_currencies=usd");
    const prices = { sol: Number(data.solana?.usd), usdt: Number(data.tether?.usd), usdc: Number(data["usd-coin"]?.usd) };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "CoinGecko", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("CoinGecko price lookup failed", error?.message || error); }

  try {
    const data = await requestJson("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    const sol = Number(data.price);
    if (Number.isFinite(sol) && sol > 0) {
      const result = { prices: { sol, usdt: 1, usdc: 1 }, source: "Binance SOL/USDT + USD stablecoin peg", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("Binance price lookup failed", error?.message || error); }

  try {
    const solData = await requestJson("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const prices = { sol: Number(solData.price), usdt: 1, usdc: 1 };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "Coinbase Exchange", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
    throw new Error("Coinbase returned invalid ticker prices");
  } catch (error) { console.warn("Coinbase price lookup failed", error?.message || error); }

  if (cached?.prices && Number.isFinite(cached.prices.sol)) {
    return { prices: cached.prices, source: cached.source + " (stale cache)", updatedAt: cached.updatedAt };
  }
  return { prices: null, source: "unavailable", updatedAt: null };
}

async function lookupSolscanWallet(address, env) {
  if (!env.SOLSCAN_API_KEY) return null;
  const headers = { accept: "application/json", token: env.SOLSCAN_API_KEY };
  const base = "https://pro-api.solscan.io/v2.0";
  const metadataResponse = await fetch(base + "/account/metadata?address=" + encodeURIComponent(address), { headers });
  if (metadataResponse.ok) {
    const result = await metadataResponse.json();
    if (!result?.success) {
      const detail = result?.errors?.message || result?.message || "API returned success=false";
      throw new Error("Solscan metadata: " + detail);
    }
    return result.data || null;
  }
  if (metadataResponse.status !== 401 && metadataResponse.status !== 403) {
    if (metadataResponse.status === 404) return null;
    let detail = "";
    try { const body = await metadataResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata HTTP " + metadataResponse.status + (detail ? ": " + detail : ""));
  }

  // Metadata is restricted on some API plans. Try the less descriptive account detail endpoint.
  const detailResponse = await fetch(base + "/account/detail?address=" + encodeURIComponent(address), { headers });
  if (!detailResponse.ok) {
    let detail = "";
    try { const body = await detailResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata access restricted (HTTP " + metadataResponse.status + "); account detail fallback HTTP " + detailResponse.status + (detail ? ": " + detail : ""));
  }
  const detailResult = await detailResponse.json();
  if (!detailResult?.success) {
    const detail = detailResult?.errors?.message || detailResult?.message || "API returned success=false";
    throw new Error("Solscan account detail: " + detail);
  }
  const account = detailResult.data || {};
  return {
    account_address: account.account || address,
    account_type: account.type || "unknown",
    owner_program: account.owner_program || "",
    executable: !!account.executable,
    is_oncurve: account.is_oncurve,
    account_tags: [],
    _source: "account_detail"
  };
}

function parseCsvRow(line) { const out=[]; let v="",q=false; for(let i=0;i<line.length;i++){const c=line[i]; if(c==='"'){if(q&&line[i+1]==='"'){v+='"';i++;}else q=!q;}else if(c===","&&!q){out.push(v);v="";}else v+=c;}out.push(v);return out; }

async function lookupOpenSolanaLabel(address, env) {
  const key = "open-solana-labels:v1";
  let csv = await env.CRYPTO_TRACKER_KV.get(key);
  if (!csv) {
    const response = await fetch("https://raw.githubusercontent.com/prettydeath/wallet-attribution/main/data/solana.csv");
    if (!response.ok) throw new Error("Public label source HTTP " + response.status);
    csv = await response.text();
    if (!csv.startsWith("address,network,entity,label,")) throw new Error("Public label source format changed");
    await env.CRYPTO_TRACKER_KV.put(key, csv, { expirationTtl: 21600 });
  }
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const headers = parseCsvRow(lines.shift());
  const ix = Object.fromEntries(headers.map((v, i) => [v.trim(), i]));
  for (const line of lines) {
    const f = parseCsvRow(line);
    if (f[ix.address] !== address || f[ix.network] !== "solana") continue;
    if (!["official", "onchain-event"].includes(f[ix.method])) continue;
    if (!["exchange", "sanctioned", "frozen"].includes(f[ix.category])) continue;
    if (!["high", "medium"].includes(f[ix.confidence])) continue;
    return { label: f[ix.label] || f[ix.entity] || f[ix.category], category: f[ix.category], tags: (f[ix.tags] || "").split(";").filter(Boolean), source: f[ix.source] || "", sourceUrl: f[ix.source_url] || "", confidence: f[ix.confidence] === "high" ? "verified" : "likely" };
  }
  return null;
}

function applyOpenSolanaLabel(wallet, label) {
  wallet.externalLabel = label.label;
  wallet.externalTags = label.tags;
  wallet.externalType = label.category;
  wallet.externalSource = label.source;
  wallet.externalSourceUrl = label.sourceUrl;
  wallet.externalConfidence = label.confidence || "verified";
  wallet.identification = "open_labels";
  if (label.category === "exchange") wallet.category = "exchange";
  if (!wallet.userLabel) wallet.label = label.label.slice(0, 40);
}
function normalizeSolscanTags(value) {
  if (Array.isArray(value)) return value.map(tag => String(tag)).filter(Boolean);
  if (typeof value === "string") return value.split(/[,;|]/).map(tag => tag.trim()).filter(Boolean);
  return [];
}

function inferWalletCategory(metadata) {
  const tags = normalizeSolscanTags(metadata?.account_tags).map(tag => tag.toLowerCase());
  const text = tags.join(" ") + " " + String(metadata?.account_type || "").toLowerCase();
  if (/exchange|cex|centralized|custod/.test(text)) return "exchange";
  if (/gambling|casino|betting/.test(text)) return "casino";
  if (/defi|dex|protocol|pool|lending|staking/.test(text)) return "defi";
  if (/payment|processor/.test(text)) return "payment";
  return "unknown";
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

async function setTelegramMiniAppMenu(env, chatId) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setChatMenuButton", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      menu_button: {
        type: "web_app",
        text: "Open App",
        web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" }
      }
    })
  });
}

async function validateTelegramInitData(initData, env) {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (diff !== 0) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user?.id || String(user.id) !== String(env.TELEGRAM_USER_ID)) return null;
  return user;
}

function premiumWelcome() {
  return "◈  LOANSCAMTRACKER\nSMART WALLET MONITORING\n\nYour Solana assets. One clear overview.\n\n●  SYSTEM ONLINE\nAssets monitored: SOL · USDT · USDC";
}

function mainMenuKeyboard() {
  return {
    keyboard: [[{ text: "◈  OPEN LOANSCAMTRACKER", web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" } }]],
    resize_keyboard: true,
    is_persistent: true
  };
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
function walletMarkup(w,manage){
  const status=w.externalConfidence||"unknown";
  const usd=w.solUsd!==null&&w.solUsd!==undefined ? " · $"+Number(w.solUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}) : "";
  return '<div class="wallet"><div class="walletrow"><button class="btn" data-wallet="'+esc(w.id)+'">'+esc(w.label)+' · Details</button>'+(manage?'<button class="btn danger" data-remove="'+esc(w.id)+'">Remove</button>':"")+'</div><div class="address">'+esc(w.address)+'</div><div class="muted">Identity: <b>'+status.toUpperCase()+'</b>'+(w.externalLabel?' · '+esc(w.externalLabel):"")+(w.externalSource?' · '+esc(w.externalSource):"")+'</div><div class="walletbalances"><span>SOL<b>'+fmt(w.sol)+usd+'</b></span><span>USDT<b>'+fmt(w.usdt)+'</b></span><span>USDC<b>'+fmt(w.usdc)+'</b></span></div></div>';
}
function managedWalletMarkup(w){
  const categoryLabels={unknown:"Unverified",exchange:"Exchange",casino:"Casino / Gambling",defi:"DeFi / Protocol",payment:"Payment Provider",personal:"Personal Wallet",other:"Other"};
  const source=w.identification==="open_labels"?"Public verified source":w.identification==="solscan"?"Solscan data":w.identification==="manual"?"Manual":w.identification==="no_metadata"?"No Solscan metadata":w.identification==="solscan_detail"?"Solscan account detail":"Not identified";
  const confidence=w.externalConfidence||"unknown";
  const usd=w.solUsd!==null&&w.solUsd!==undefined ? " · $"+Number(w.solUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}) : "";
  return '<div class="managed-wallet"><div class="managed-top"><div class="managed-title">'+esc(w.label)+'</div><div class="managed-actions"><button class="wallet-copy" data-copy="'+esc(w.address)+'">Copy address</button><button class="btn danger" data-remove="'+esc(w.id)+'">Remove</button></div></div><div class="managed-category"><b>'+confidence.toUpperCase()+'</b> · '+esc(categoryLabels[w.category||"unknown"]||"Unverified")+' · '+esc(source)+(w.externalLabel?' · '+esc(w.externalLabel):"")+(w.externalSource?' · Source: '+esc(w.externalSource):"")+(w.externalSourceUrl?' · <a href="'+esc(w.externalSourceUrl)+'" target="_blank" rel="noopener">Evidence ↗</a>':"")+(w.externalTags&&w.externalTags.length?' · '+esc(w.externalTags.slice(0,3).join(", ")):"")+(w.externalDomain?' · '+esc(w.externalDomain):"")+(w.externalType?' · '+esc(w.externalType):"")+(w.ownerProgram?' · Owner program: '+esc(w.ownerProgram):"")+(w.accountExecutable?' · Executable account':"")+'</div><div class="managed-address">'+esc(w.address)+'</div><div class="managed-balance-grid"><span>SOL<b>'+fmt(w.sol)+usd+'</b></span><span>USDT<b>'+fmt(w.usdt)+'</b></span><span>USDC<b>'+fmt(w.usdc)+'</b></span></div><div style="margin-top:11px"><button class="btn" data-wallet="'+esc(w.id)+'">View wallet activity →</button></div></div>';
}
function renderManagedWallets(){const query=document.getElementById("walletSearch").value.trim().toLowerCase();const sort=document.getElementById("walletSort").value;let list=currentWallets.filter(w=>(w.label+" "+w.address).toLowerCase().includes(query));list.sort((a,b)=>sort==="name"?a.label.localeCompare(b.label):Number(b[sort]||0)-Number(a[sort]||0));document.getElementById("walletResults").textContent=list.length+" of "+currentWallets.length+" wallets";document.getElementById("managedWallets").innerHTML=list.map(managedWalletMarkup).join("")||'<div class="empty">No wallets match your search.</div>';}
async function loadDashboard(){
 const dashboardEl=document.getElementById("dashboardWallets"),managedEl=document.getElementById("managedWallets");
 dashboardEl.textContent="Loading wallets…";managedEl.textContent="Loading wallets…";
 try{
  if(!initData)throw new Error("Telegram did not provide login data. Close this window and open the app using the bot menu button.");
  const data=await api("/api/dashboard");currentWallets=data.wallets||[];
  const sum=k=>currentWallets.reduce((s,w)=>s+Number(w[k]||0),0),sol=sum("sol"),usdt=sum("usdt"),usdc=sum("usdc");
  document.getElementById("sol").textContent=fmt(sol)+" SOL";document.getElementById("usdt").textContent=fmt(usdt)+" USDT";document.getElementById("usdc").textContent=fmt(usdc)+" USDC";
  document.getElementById("portfolioNative").textContent=fmt(sol)+" SOL · "+fmt(usdt)+" USDT · "+fmt(usdc)+" USDC";
  const cards=currentWallets.map(w=>walletMarkup(w,false)).join("");
  dashboardEl.innerHTML=cards||'<div class="empty">No wallets added yet. Open Wallets to add one.</div>';
  document.getElementById("walletCount").textContent=currentWallets.length+" tracked addresses";
  document.getElementById("trackedCount").textContent=currentWallets.length;
  renderManagedWallets();
  if(data.portfolioUsd!==null && Number.isFinite(Number(data.portfolioUsd))){
   document.getElementById("portfolioUsd").textContent="$"+Number(data.portfolioUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
   document.getElementById("portfolioHint").textContent="Estimated value · "+(data.marketSource||"Market price");
  }else{
   document.getElementById("portfolioUsd").textContent="USD value unavailable";
   document.getElementById("portfolioHint").textContent="Live price providers are temporarily unavailable.";
  }
 }catch(e){const message=esc(e.message||"Unable to load wallet data.");dashboardEl.innerHTML='<div class="error">'+message+'</div>';managedEl.innerHTML='<div class="error">'+message+'</div>';document.getElementById("walletCount").textContent="Unable to load wallet directory";document.getElementById("portfolioUsd").textContent="Unavailable";document.getElementById("portfolioHint").textContent="Wallet service connection failed.";}
}
async function addWallet(){const address=document.getElementById("newAddress").value.trim(),label=document.getElementById("newLabel").value.trim(),category=document.getElementById("newCategory").value,msg=document.getElementById("addMessage");msg.textContent="Adding wallet…";try{const result=await api("/api/manage",{action:"add",address:address,label:label,category:category});document.getElementById("newAddress").value="";document.getElementById("newLabel").value="";document.getElementById("newCategory").value="unknown";msg.textContent=result.warnings&&result.warnings.length?"Wallet added. "+result.warnings.join(" "):"Wallet added and monitoring initialized.";await loadDashboard();}catch(e){msg.textContent=e.message;}}
async function removeWallet(id){if(!window.confirm("Remove this wallet from tracking?"))return;try{await api("/api/manage",{action:"remove",walletId:id});await loadDashboard();}catch(e){window.alert(e.message);}}
let allActivity=[];
function renderActivity(){
 const query=document.getElementById("activitySearch").value.trim().toLowerCase();
 const walletId=document.getElementById("activityWallet").value;
 const direction=document.getElementById("activityDirection").value;
 const asset=document.getElementById("activityAsset").value;
 const filtered=allActivity.filter(t=>{
  const wallet=currentWallets.find(w=>w.id===t.walletId);
  const searchable=(t.wallet+" "+(wallet?wallet.address:"")).toLowerCase();
  return (!query||searchable.includes(query))&&(walletId==="all"||t.walletId===walletId)&&(direction==="all"||t.direction===direction)&&(asset==="all"||t.symbol===asset);
 });
 document.getElementById("activityCount").textContent=filtered.length+" transactions · "+(walletId==="all"?"All wallets":(currentWallets.find(w=>w.id===walletId)?.label||"Selected wallet"));
 const groups={};
 filtered.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});
 const html=Object.entries(groups).map(([date,items])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+items.map(t=>'<a class="activity-row" href="'+esc(t.url)+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.wallet)+' · '+esc(t.symbol)+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");
 document.getElementById("activityList").innerHTML=html||'<div class="empty">No transactions match these filters.</div>';
}
async function loadActivity(){
 const el=document.getElementById("activityList");el.textContent="Loading transactions…";
 try{
  const d=await api("/api/activity");allActivity=d.activity||[];
  const select=document.getElementById("activityWallet"),previous=select.value||"all";
  select.innerHTML='<option value="all">All wallets</option>'+currentWallets.map(w=>'<option value="'+esc(w.id)+'">'+esc(w.label)+'</option>').join("");
  select.value=currentWallets.some(w=>w.id===previous)?previous:"all";
  renderActivity();
 }catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}
}
function activityMarkup(items){if(!items.length)return '<div class="empty">No transactions found for this wallet.</div>';const groups={};items.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});return Object.entries(groups).map(([date,rows])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+rows.map(t=>'<a class="activity-row" href="'+esc(t.url||"#")+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.symbol||"Transfer")+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");}
async function openWalletDetails(id){const w=currentWallets.find(x=>x.id===id);if(!w)return;document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="walletDetail"));document.querySelectorAll("nav button").forEach(b=>b.classList.remove("active"));document.getElementById("walletDetailCard").innerHTML=walletMarkup(w,false)+'<div class="muted">Solana Mainnet · Monitoring enabled</div>';const el=document.getElementById("walletActivity");el.textContent="Loading wallet transactions…";try{const d=await api("/api/activity",{walletId:id});el.innerHTML=activityMarkup(d.activity||[]);}catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}}

async function saveNotifications(){const toggle=document.getElementById("notifyToggle"),enabled=toggle.checked;try{await api("/api/manage",{action:"notifications",enabled:enabled});document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(e){document.getElementById("notifyStatus").textContent=e.message;toggle.checked=!enabled;}}
async function loadNotificationSetting(){try{const d=await api("/api/dashboard"),enabled=d.notificationsEnabled!==false;document.getElementById("notifyToggle").checked=enabled;document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(_){}}
["activitySearch","activityWallet","activityDirection","activityAsset"].forEach(id=>{const el=document.getElementById(id);el.addEventListener(id==="activitySearch"?"input":"change",renderActivity);});
document.querySelectorAll("nav button").forEach(button=>button.addEventListener("click",()=>{document.querySelectorAll("nav button").forEach(x=>x.classList.toggle("active",x===button));document.querySelectorAll(".page").forEach(x=>x.classList.toggle("active",x.id===button.dataset.page));if(button.dataset.page==="activity")loadActivity();if(button.dataset.page==="wallets")loadDashboard();}));
document.addEventListener("click",event=>{const copy=event.target.closest("[data-copy]");if(copy){const address=copy.dataset.copy;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(address).then(()=>{copy.textContent="Copied";setTimeout(()=>copy.textContent="Copy address",1400);}).catch(()=>window.prompt("Copy wallet address",address));}else{window.prompt("Copy wallet address",address);}return;}const remove=event.target.closest("[data-remove]");if(remove){removeWallet(remove.dataset.remove);return;}const wallet=event.target.closest("[data-wallet]");if(wallet){openWalletDetails(wallet.dataset.wallet);return;}const refresh=event.target.closest("[data-refresh]");if(refresh){if(refresh.dataset.refresh==="activity")loadActivity();else loadDashboard();}});
document.getElementById("backToWallets").addEventListener("click",()=>{document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="wallets"));document.querySelectorAll("nav button").forEach(b=>b.classList.toggle("active",b.dataset.page==="wallets"));});
document.getElementById("refreshWalletActivity").addEventListener("click",()=>{const active=document.getElementById("walletDetailCard").querySelector("[data-wallet]");if(active)openWalletDetails(active.dataset.wallet);});
document.getElementById("walletSearch").addEventListener("input",renderManagedWallets);
document.getElementById("walletSort").addEventListener("change",renderManagedWallets);
document.getElementById("toggleAddWallet").addEventListener("click",()=>{const body=document.getElementById("walletAddForm"),collapsed=body.classList.toggle("collapsed");document.getElementById("toggleAddWallet").setAttribute("aria-expanded",String(!collapsed));document.getElementById("addChevron").textContent=collapsed?"+":"−";});
document.getElementById("addWalletButton").addEventListener("click",addWallet);
document.getElementById("notifyToggle").addEventListener("change",saveNotifications);
window.addEventListener("error",event=>{const el=document.getElementById("dashboardWallets");if(el)el.innerHTML='<div class="error">App error: '+esc(event.message)+'</div>';});
loadDashboard();loadNotificationSetting();setInterval(loadDashboard,60000);
</script></body></html>`; 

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
      body = "◉  MY WALLETS\n\n" + (wallets.length ? wallets.map(w => "▰  " + w.label + "\n" + w.address + "\nWallet ID: " + w.id).join("\n\n") : "No Solana wallets added yet.\n\nUse /addwallet to add your first wallet.");
    } else if (callback.data === "alerts") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◈  ALERTS & MONITORING\n\n" + (wallets.length ? wallets.map(w => "●  " + w.label + "\nSOL  ·  USDT  ·  USDC\nMonitoring enabled").join("\n\n") : "No wallets are being monitored.");
    } else if (callback.data === "test") {
      body = "✓  TEST NOTIFICATION\n\nTelegram notifications are working correctly.\n\nYour alert channel is ready.";
    } else if (callback.data === "dashboard") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      const lines = [];
      for (const wallet of wallets) {
        const native = await getNativeBalance(wallet, env);
        const tokens = await getSolTokenBalances(wallet.address, env);
        lines.push("▰  " + wallet.label + "\n\n◎  SOL       " + formatAmount(Number(native)) + "\n₮  USDT    " + formatAmount(tokens.USDT.amount) + "\n◉  USDC    " + formatAmount(tokens.USDC.amount));
      }
      body = "▦  PORTFOLIO DASHBOARD\n\n" + (lines.length ? lines.join("\n\n────────────\n\n") : "No wallets added yet.\n\nUse /addwallet to get started.");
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
    await setTelegramMiniAppMenu(env, chatId);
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
      lines.push(wallet.label + " (" + wallet.chain + ")\nID: " + wallet.id + "\n" + nativeStatus + "\n" + tokenStatus);
    }
    return sendTelegram(env, chatId, "WalletTracker status\n\n" + lines.join("\n\n"));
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
      const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
      if (notificationsEnabled && previous !== null && previous !== balance) {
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
              const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
              if (notificationsEnabled && deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / (10 ** token.decimals);
                const direction = delta > 0 ? "INCOMING " : "OUTGOING ";
                await sendTelegram(env, env.TELEGRAM_USER_ID,
                  (delta > 0 ? "↗  INCOMING " : "↘  OUTGOING ") + symbol +
                  "\n\nWallet\n" + wallet.label +
                  "\n\nAmount\n" + (delta > 0 ? "+" : "") + formatAmount(delta) + " " + symbol +
                  "\n\nNetwork\nSolana" +
                  "\n\nView transaction\nhttps://solscan.io/tx/" + item.signature);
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

async function getMarketPrices(env) {
  const cacheKey = "market-prices:sol-usdt-usdc";
  const now = Date.now();
  const cachedRaw = await env.CRYPTO_TRACKER_KV.get(cacheKey);
  let cached = null;
  try { cached = cachedRaw ? JSON.parse(cachedRaw) : null; } catch {}
  if (cached && now - cached.updatedAt < 60000) {
    return { prices: cached.prices, source: cached.source + " (cached)", updatedAt: cached.updatedAt };
  }

  const requestJson = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { "accept": "application/json" } });
      if (!response.ok) throw new Error("Price provider HTTP " + response.status);
      return await response.json();
    } finally { clearTimeout(timer); }
  };

  try {
    const data = await requestJson("https://api.coingecko.com/api/v3/simple/price?ids=solana,tether,usd-coin&vs_currencies=usd");
    const prices = { sol: Number(data.solana?.usd), usdt: Number(data.tether?.usd), usdc: Number(data["usd-coin"]?.usd) };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "CoinGecko", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("CoinGecko price lookup failed", error?.message || error); }

  try {
    const data = await requestJson("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    const sol = Number(data.price);
    if (Number.isFinite(sol) && sol > 0) {
      const result = { prices: { sol, usdt: 1, usdc: 1 }, source: "Binance SOL/USDT + USD stablecoin peg", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("Binance price lookup failed", error?.message || error); }

  try {
    const solData = await requestJson("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const prices = { sol: Number(solData.price), usdt: 1, usdc: 1 };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "Coinbase Exchange", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
    throw new Error("Coinbase returned invalid ticker prices");
  } catch (error) { console.warn("Coinbase price lookup failed", error?.message || error); }

  if (cached?.prices && Number.isFinite(cached.prices.sol)) {
    return { prices: cached.prices, source: cached.source + " (stale cache)", updatedAt: cached.updatedAt };
  }
  return { prices: null, source: "unavailable", updatedAt: null };
}

async function lookupSolscanWallet(address, env) {
  if (!env.SOLSCAN_API_KEY) return null;
  const headers = { accept: "application/json", token: env.SOLSCAN_API_KEY };
  const base = "https://pro-api.solscan.io/v2.0";
  const metadataResponse = await fetch(base + "/account/metadata?address=" + encodeURIComponent(address), { headers });
  if (metadataResponse.ok) {
    const result = await metadataResponse.json();
    if (!result?.success) {
      const detail = result?.errors?.message || result?.message || "API returned success=false";
      throw new Error("Solscan metadata: " + detail);
    }
    return result.data || null;
  }
  if (metadataResponse.status !== 401 && metadataResponse.status !== 403) {
    if (metadataResponse.status === 404) return null;
    let detail = "";
    try { const body = await metadataResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata HTTP " + metadataResponse.status + (detail ? ": " + detail : ""));
  }

  // Metadata is restricted on some API plans. Try the less descriptive account detail endpoint.
  const detailResponse = await fetch(base + "/account/detail?address=" + encodeURIComponent(address), { headers });
  if (!detailResponse.ok) {
    let detail = "";
    try { const body = await detailResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata access restricted (HTTP " + metadataResponse.status + "); account detail fallback HTTP " + detailResponse.status + (detail ? ": " + detail : ""));
  }
  const detailResult = await detailResponse.json();
  if (!detailResult?.success) {
    const detail = detailResult?.errors?.message || detailResult?.message || "API returned success=false";
    throw new Error("Solscan account detail: " + detail);
  }
  const account = detailResult.data || {};
  return {
    account_address: account.account || address,
    account_type: account.type || "unknown",
    owner_program: account.owner_program || "",
    executable: !!account.executable,
    is_oncurve: account.is_oncurve,
    account_tags: [],
    _source: "account_detail"
  };
}

function parseCsvRow(line) { const out=[]; let v="",q=false; for(let i=0;i<line.length;i++){const c=line[i]; if(c==='"'){if(q&&line[i+1]==='"'){v+='"';i++;}else q=!q;}else if(c===","&&!q){out.push(v);v="";}else v+=c;}out.push(v);return out; }

async function lookupOpenSolanaLabel(address, env) {
  const key = "open-solana-labels:v1";
  let csv = await env.CRYPTO_TRACKER_KV.get(key);
  if (!csv) {
    const response = await fetch("https://raw.githubusercontent.com/prettydeath/wallet-attribution/main/data/solana.csv");
    if (!response.ok) throw new Error("Public label source HTTP " + response.status);
    csv = await response.text();
    if (!csv.startsWith("address,network,entity,label,")) throw new Error("Public label source format changed");
    await env.CRYPTO_TRACKER_KV.put(key, csv, { expirationTtl: 21600 });
  }
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const headers = parseCsvRow(lines.shift());
  const ix = Object.fromEntries(headers.map((v, i) => [v.trim(), i]));
  for (const line of lines) {
    const f = parseCsvRow(line);
    if (f[ix.address] !== address || f[ix.network] !== "solana") continue;
    if (!["official", "onchain-event"].includes(f[ix.method])) continue;
    if (!["exchange", "sanctioned", "frozen"].includes(f[ix.category])) continue;
    if (!["high", "medium"].includes(f[ix.confidence])) continue;
    return { label: f[ix.label] || f[ix.entity] || f[ix.category], category: f[ix.category], tags: (f[ix.tags] || "").split(";").filter(Boolean), source: f[ix.source] || "", sourceUrl: f[ix.source_url] || "", confidence: f[ix.confidence] === "high" ? "verified" : "likely" };
  }
  return null;
}

function applyOpenSolanaLabel(wallet, label) {
  wallet.externalLabel = label.label;
  wallet.externalTags = label.tags;
  wallet.externalType = label.category;
  wallet.externalSource = label.source;
  wallet.externalSourceUrl = label.sourceUrl;
  wallet.externalConfidence = label.confidence || "verified";
  wallet.identification = "open_labels";
  if (label.category === "exchange") wallet.category = "exchange";
  if (!wallet.userLabel) wallet.label = label.label.slice(0, 40);
}
function normalizeSolscanTags(value) {
  if (Array.isArray(value)) return value.map(tag => String(tag)).filter(Boolean);
  if (typeof value === "string") return value.split(/[,;|]/).map(tag => tag.trim()).filter(Boolean);
  return [];
}

function inferWalletCategory(metadata) {
  const tags = normalizeSolscanTags(metadata?.account_tags).map(tag => tag.toLowerCase());
  const text = tags.join(" ") + " " + String(metadata?.account_type || "").toLowerCase();
  if (/exchange|cex|centralized|custod/.test(text)) return "exchange";
  if (/gambling|casino|betting/.test(text)) return "casino";
  if (/defi|dex|protocol|pool|lending|staking/.test(text)) return "defi";
  if (/payment|processor/.test(text)) return "payment";
  return "unknown";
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

async function setTelegramMiniAppMenu(env, chatId) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setChatMenuButton", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      menu_button: {
        type: "web_app",
        text: "Open App",
        web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" }
      }
    })
  });
}

async function validateTelegramInitData(initData, env) {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (diff !== 0) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user?.id || String(user.id) !== String(env.TELEGRAM_USER_ID)) return null;
  return user;
}

function premiumWelcome() {
  return "◈  LOANSCAMTRACKER\nSMART WALLET MONITORING\n\nYour Solana assets. One clear overview.\n\n●  SYSTEM ONLINE\nAssets monitored: SOL · USDT · USDC";
}

function mainMenuKeyboard() {
  return {
    keyboard: [[{ text: "◈  OPEN LOANSCAMTRACKER", web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" } }]],
    resize_keyboard: true,
    is_persistent: true
  };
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
+Number(w.solUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"";return '<div class="managed-wallet"><div class="managed-top"><div class="managed-title">'+esc(w.label)+'</div><div class="managed-actions"><button class="wallet-copy" data-copy="'+esc(w.address)+'">Copy address</button><button class="btn danger" data-remove="'+esc(w.id)+'">Remove</button></div></div><div class="managed-category"><b>'+confidence.toUpperCase()+'</b> · '+esc(categoryLabels[w.category||"unknown"]||"Unverified")+' · '+esc(source)+(w.externalLabel?' · '+esc(w.externalLabel):"")+(w.externalSource?' · Source: '+esc(w.externalSource):"")+(w.externalSourceUrl?' · <a href="'+esc(w.externalSourceUrl)+'" target="_blank" rel="noopener">Evidence ↗</a>':"")+(w.externalTags&&w.externalTags.length?' · '+esc(w.externalTags.slice(0,3).join(", ")):"")+(w.externalDomain?' · '+esc(w.externalDomain):"")+(w.externalType?' · '+esc(w.externalType):"")+(w.ownerProgram?' · Owner program: '+esc(w.ownerProgram):"")+(w.accountExecutable?' · Executable account':"")+'</div><div class="managed-address">'+esc(w.address)+'</div><div class="managed-balance-grid"><span>SOL<b>'+fmt(w.sol)+usd+'</b></span><span>USDT<b>'+fmt(w.usdt)+'</b></span><span>USDC<b>'+fmt(w.usdc)+'</b></span></div><div style="margin-top:11px"><button class="btn" data-wallet="'+esc(w.id)+'">View wallet activity →</button></div></div>';}
function renderManagedWallets(){const query=document.getElementById("walletSearch").value.trim().toLowerCase();const sort=document.getElementById("walletSort").value;let list=currentWallets.filter(w=>(w.label+" "+w.address).toLowerCase().includes(query));list.sort((a,b)=>sort==="name"?a.label.localeCompare(b.label):Number(b[sort]||0)-Number(a[sort]||0));document.getElementById("walletResults").textContent=list.length+" of "+currentWallets.length+" wallets";document.getElementById("managedWallets").innerHTML=list.map(managedWalletMarkup).join("")||'<div class="empty">No wallets match your search.</div>';}
async function loadDashboard(){
 const dashboardEl=document.getElementById("dashboardWallets"),managedEl=document.getElementById("managedWallets");
 dashboardEl.textContent="Loading wallets…";managedEl.textContent="Loading wallets…";
 try{
  if(!initData)throw new Error("Telegram did not provide login data. Close this window and open the app using the bot menu button.");
  const data=await api("/api/dashboard");currentWallets=data.wallets||[];
  const sum=k=>currentWallets.reduce((s,w)=>s+Number(w[k]||0),0),sol=sum("sol"),usdt=sum("usdt"),usdc=sum("usdc");
  document.getElementById("sol").textContent=fmt(sol)+" SOL";document.getElementById("usdt").textContent=fmt(usdt)+" USDT";document.getElementById("usdc").textContent=fmt(usdc)+" USDC";
  document.getElementById("portfolioNative").textContent=fmt(sol)+" SOL · "+fmt(usdt)+" USDT · "+fmt(usdc)+" USDC";
  const cards=currentWallets.map(w=>walletMarkup(w,false)).join("");
  dashboardEl.innerHTML=cards||'<div class="empty">No wallets added yet. Open Wallets to add one.</div>';
  document.getElementById("walletCount").textContent=currentWallets.length+" tracked addresses";
  document.getElementById("trackedCount").textContent=currentWallets.length;
  renderManagedWallets();
  if(data.portfolioUsd!==null && Number.isFinite(Number(data.portfolioUsd))){
   document.getElementById("portfolioUsd").textContent="$"+Number(data.portfolioUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
   document.getElementById("portfolioHint").textContent="Estimated value · "+(data.marketSource||"Market price");
  }else{
   document.getElementById("portfolioUsd").textContent="USD value unavailable";
   document.getElementById("portfolioHint").textContent="Live price providers are temporarily unavailable.";
  }
 }catch(e){const message=esc(e.message||"Unable to load wallet data.");dashboardEl.innerHTML='<div class="error">'+message+'</div>';managedEl.innerHTML='<div class="error">'+message+'</div>';document.getElementById("walletCount").textContent="Unable to load wallet directory";document.getElementById("portfolioUsd").textContent="Unavailable";document.getElementById("portfolioHint").textContent="Wallet service connection failed.";}
}
async function addWallet(){const address=document.getElementById("newAddress").value.trim(),label=document.getElementById("newLabel").value.trim(),category=document.getElementById("newCategory").value,msg=document.getElementById("addMessage");msg.textContent="Adding wallet…";try{const result=await api("/api/manage",{action:"add",address:address,label:label,category:category});document.getElementById("newAddress").value="";document.getElementById("newLabel").value="";document.getElementById("newCategory").value="unknown";msg.textContent=result.warnings&&result.warnings.length?"Wallet added. "+result.warnings.join(" "):"Wallet added and monitoring initialized.";await loadDashboard();}catch(e){msg.textContent=e.message;}}
async function removeWallet(id){if(!window.confirm("Remove this wallet from tracking?"))return;try{await api("/api/manage",{action:"remove",walletId:id});await loadDashboard();}catch(e){window.alert(e.message);}}
let allActivity=[];
function renderActivity(){
 const query=document.getElementById("activitySearch").value.trim().toLowerCase();
 const walletId=document.getElementById("activityWallet").value;
 const direction=document.getElementById("activityDirection").value;
 const asset=document.getElementById("activityAsset").value;
 const filtered=allActivity.filter(t=>{
  const wallet=currentWallets.find(w=>w.id===t.walletId);
  const searchable=(t.wallet+" "+(wallet?wallet.address:"")).toLowerCase();
  return (!query||searchable.includes(query))&&(walletId==="all"||t.walletId===walletId)&&(direction==="all"||t.direction===direction)&&(asset==="all"||t.symbol===asset);
 });
 document.getElementById("activityCount").textContent=filtered.length+" transactions · "+(walletId==="all"?"All wallets":(currentWallets.find(w=>w.id===walletId)?.label||"Selected wallet"));
 const groups={};
 filtered.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});
 const html=Object.entries(groups).map(([date,items])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+items.map(t=>'<a class="activity-row" href="'+esc(t.url)+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.wallet)+' · '+esc(t.symbol)+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");
 document.getElementById("activityList").innerHTML=html||'<div class="empty">No transactions match these filters.</div>';
}
async function loadActivity(){
 const el=document.getElementById("activityList");el.textContent="Loading transactions…";
 try{
  const d=await api("/api/activity");allActivity=d.activity||[];
  const select=document.getElementById("activityWallet"),previous=select.value||"all";
  select.innerHTML='<option value="all">All wallets</option>'+currentWallets.map(w=>'<option value="'+esc(w.id)+'">'+esc(w.label)+'</option>').join("");
  select.value=currentWallets.some(w=>w.id===previous)?previous:"all";
  renderActivity();
 }catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}
}
function activityMarkup(items){if(!items.length)return '<div class="empty">No transactions found for this wallet.</div>';const groups={};items.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});return Object.entries(groups).map(([date,rows])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+rows.map(t=>'<a class="activity-row" href="'+esc(t.url||"#")+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.symbol||"Transfer")+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");}
async function openWalletDetails(id){const w=currentWallets.find(x=>x.id===id);if(!w)return;document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="walletDetail"));document.querySelectorAll("nav button").forEach(b=>b.classList.remove("active"));document.getElementById("walletDetailCard").innerHTML=walletMarkup(w,false)+'<div class="muted">Solana Mainnet · Monitoring enabled</div>';const el=document.getElementById("walletActivity");el.textContent="Loading wallet transactions…";try{const d=await api("/api/activity",{walletId:id});el.innerHTML=activityMarkup(d.activity||[]);}catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}}

async function saveNotifications(){const toggle=document.getElementById("notifyToggle"),enabled=toggle.checked;try{await api("/api/manage",{action:"notifications",enabled:enabled});document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(e){document.getElementById("notifyStatus").textContent=e.message;toggle.checked=!enabled;}}
async function loadNotificationSetting(){try{const d=await api("/api/dashboard"),enabled=d.notificationsEnabled!==false;document.getElementById("notifyToggle").checked=enabled;document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(_){}}
["activitySearch","activityWallet","activityDirection","activityAsset"].forEach(id=>{const el=document.getElementById(id);el.addEventListener(id==="activitySearch"?"input":"change",renderActivity);});
document.querySelectorAll("nav button").forEach(button=>button.addEventListener("click",()=>{document.querySelectorAll("nav button").forEach(x=>x.classList.toggle("active",x===button));document.querySelectorAll(".page").forEach(x=>x.classList.toggle("active",x.id===button.dataset.page));if(button.dataset.page==="activity")loadActivity();if(button.dataset.page==="wallets")loadDashboard();}));
document.addEventListener("click",event=>{const copy=event.target.closest("[data-copy]");if(copy){const address=copy.dataset.copy;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(address).then(()=>{copy.textContent="Copied";setTimeout(()=>copy.textContent="Copy address",1400);}).catch(()=>window.prompt("Copy wallet address",address));}else{window.prompt("Copy wallet address",address);}return;}const remove=event.target.closest("[data-remove]");if(remove){removeWallet(remove.dataset.remove);return;}const wallet=event.target.closest("[data-wallet]");if(wallet){openWalletDetails(wallet.dataset.wallet);return;}const refresh=event.target.closest("[data-refresh]");if(refresh){if(refresh.dataset.refresh==="activity")loadActivity();else loadDashboard();}});
document.getElementById("backToWallets").addEventListener("click",()=>{document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="wallets"));document.querySelectorAll("nav button").forEach(b=>b.classList.toggle("active",b.dataset.page==="wallets"));});
document.getElementById("refreshWalletActivity").addEventListener("click",()=>{const active=document.getElementById("walletDetailCard").querySelector("[data-wallet]");if(active)openWalletDetails(active.dataset.wallet);});
document.getElementById("walletSearch").addEventListener("input",renderManagedWallets);
document.getElementById("walletSort").addEventListener("change",renderManagedWallets);
document.getElementById("toggleAddWallet").addEventListener("click",()=>{const body=document.getElementById("walletAddForm"),collapsed=body.classList.toggle("collapsed");document.getElementById("toggleAddWallet").setAttribute("aria-expanded",String(!collapsed));document.getElementById("addChevron").textContent=collapsed?"+":"−";});
document.getElementById("addWalletButton").addEventListener("click",addWallet);
document.getElementById("notifyToggle").addEventListener("change",saveNotifications);
window.addEventListener("error",event=>{const el=document.getElementById("dashboardWallets");if(el)el.innerHTML='<div class="error">App error: '+esc(event.message)+'</div>';});
loadDashboard();loadNotificationSetting();setInterval(loadDashboard,60000);
</script></body></html>`; 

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
      body = "◉  MY WALLETS\n\n" + (wallets.length ? wallets.map(w => "▰  " + w.label + "\n" + w.address + "\nWallet ID: " + w.id).join("\n\n") : "No Solana wallets added yet.\n\nUse /addwallet to add your first wallet.");
    } else if (callback.data === "alerts") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◈  ALERTS & MONITORING\n\n" + (wallets.length ? wallets.map(w => "●  " + w.label + "\nSOL  ·  USDT  ·  USDC\nMonitoring enabled").join("\n\n") : "No wallets are being monitored.");
    } else if (callback.data === "test") {
      body = "✓  TEST NOTIFICATION\n\nTelegram notifications are working correctly.\n\nYour alert channel is ready.";
    } else if (callback.data === "dashboard") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      const lines = [];
      for (const wallet of wallets) {
        const native = await getNativeBalance(wallet, env);
        const tokens = await getSolTokenBalances(wallet.address, env);
        lines.push("▰  " + wallet.label + "\n\n◎  SOL       " + formatAmount(Number(native)) + "\n₮  USDT    " + formatAmount(tokens.USDT.amount) + "\n◉  USDC    " + formatAmount(tokens.USDC.amount));
      }
      body = "▦  PORTFOLIO DASHBOARD\n\n" + (lines.length ? lines.join("\n\n────────────\n\n") : "No wallets added yet.\n\nUse /addwallet to get started.");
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
    await setTelegramMiniAppMenu(env, chatId);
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
      lines.push(wallet.label + " (" + wallet.chain + ")\nID: " + wallet.id + "\n" + nativeStatus + "\n" + tokenStatus);
    }
    return sendTelegram(env, chatId, "WalletTracker status\n\n" + lines.join("\n\n"));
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
      const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
      if (notificationsEnabled && previous !== null && previous !== balance) {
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
              const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
              if (notificationsEnabled && deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / (10 ** token.decimals);
                const direction = delta > 0 ? "INCOMING " : "OUTGOING ";
                await sendTelegram(env, env.TELEGRAM_USER_ID,
                  (delta > 0 ? "↗  INCOMING " : "↘  OUTGOING ") + symbol +
                  "\n\nWallet\n" + wallet.label +
                  "\n\nAmount\n" + (delta > 0 ? "+" : "") + formatAmount(delta) + " " + symbol +
                  "\n\nNetwork\nSolana" +
                  "\n\nView transaction\nhttps://solscan.io/tx/" + item.signature);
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

async function getMarketPrices(env) {
  const cacheKey = "market-prices:sol-usdt-usdc";
  const now = Date.now();
  const cachedRaw = await env.CRYPTO_TRACKER_KV.get(cacheKey);
  let cached = null;
  try { cached = cachedRaw ? JSON.parse(cachedRaw) : null; } catch {}
  if (cached && now - cached.updatedAt < 60000) {
    return { prices: cached.prices, source: cached.source + " (cached)", updatedAt: cached.updatedAt };
  }

  const requestJson = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { "accept": "application/json" } });
      if (!response.ok) throw new Error("Price provider HTTP " + response.status);
      return await response.json();
    } finally { clearTimeout(timer); }
  };

  try {
    const data = await requestJson("https://api.coingecko.com/api/v3/simple/price?ids=solana,tether,usd-coin&vs_currencies=usd");
    const prices = { sol: Number(data.solana?.usd), usdt: Number(data.tether?.usd), usdc: Number(data["usd-coin"]?.usd) };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "CoinGecko", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("CoinGecko price lookup failed", error?.message || error); }

  try {
    const data = await requestJson("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    const sol = Number(data.price);
    if (Number.isFinite(sol) && sol > 0) {
      const result = { prices: { sol, usdt: 1, usdc: 1 }, source: "Binance SOL/USDT + USD stablecoin peg", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("Binance price lookup failed", error?.message || error); }

  try {
    const solData = await requestJson("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const prices = { sol: Number(solData.price), usdt: 1, usdc: 1 };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "Coinbase Exchange", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
    throw new Error("Coinbase returned invalid ticker prices");
  } catch (error) { console.warn("Coinbase price lookup failed", error?.message || error); }

  if (cached?.prices && Number.isFinite(cached.prices.sol)) {
    return { prices: cached.prices, source: cached.source + " (stale cache)", updatedAt: cached.updatedAt };
  }
  return { prices: null, source: "unavailable", updatedAt: null };
}

async function lookupSolscanWallet(address, env) {
  if (!env.SOLSCAN_API_KEY) return null;
  const headers = { accept: "application/json", token: env.SOLSCAN_API_KEY };
  const base = "https://pro-api.solscan.io/v2.0";
  const metadataResponse = await fetch(base + "/account/metadata?address=" + encodeURIComponent(address), { headers });
  if (metadataResponse.ok) {
    const result = await metadataResponse.json();
    if (!result?.success) {
      const detail = result?.errors?.message || result?.message || "API returned success=false";
      throw new Error("Solscan metadata: " + detail);
    }
    return result.data || null;
  }
  if (metadataResponse.status !== 401 && metadataResponse.status !== 403) {
    if (metadataResponse.status === 404) return null;
    let detail = "";
    try { const body = await metadataResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata HTTP " + metadataResponse.status + (detail ? ": " + detail : ""));
  }

  // Metadata is restricted on some API plans. Try the less descriptive account detail endpoint.
  const detailResponse = await fetch(base + "/account/detail?address=" + encodeURIComponent(address), { headers });
  if (!detailResponse.ok) {
    let detail = "";
    try { const body = await detailResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata access restricted (HTTP " + metadataResponse.status + "); account detail fallback HTTP " + detailResponse.status + (detail ? ": " + detail : ""));
  }
  const detailResult = await detailResponse.json();
  if (!detailResult?.success) {
    const detail = detailResult?.errors?.message || detailResult?.message || "API returned success=false";
    throw new Error("Solscan account detail: " + detail);
  }
  const account = detailResult.data || {};
  return {
    account_address: account.account || address,
    account_type: account.type || "unknown",
    owner_program: account.owner_program || "",
    executable: !!account.executable,
    is_oncurve: account.is_oncurve,
    account_tags: [],
    _source: "account_detail"
  };
}

function parseCsvRow(line) { const out=[]; let v="",q=false; for(let i=0;i<line.length;i++){const c=line[i]; if(c==='"'){if(q&&line[i+1]==='"'){v+='"';i++;}else q=!q;}else if(c===","&&!q){out.push(v);v="";}else v+=c;}out.push(v);return out; }

async function lookupOpenSolanaLabel(address, env) {
  const key = "open-solana-labels:v1";
  let csv = await env.CRYPTO_TRACKER_KV.get(key);
  if (!csv) {
    const response = await fetch("https://raw.githubusercontent.com/prettydeath/wallet-attribution/main/data/solana.csv");
    if (!response.ok) throw new Error("Public label source HTTP " + response.status);
    csv = await response.text();
    if (!csv.startsWith("address,network,entity,label,")) throw new Error("Public label source format changed");
    await env.CRYPTO_TRACKER_KV.put(key, csv, { expirationTtl: 21600 });
  }
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const headers = parseCsvRow(lines.shift());
  const ix = Object.fromEntries(headers.map((v, i) => [v.trim(), i]));
  for (const line of lines) {
    const f = parseCsvRow(line);
    if (f[ix.address] !== address || f[ix.network] !== "solana") continue;
    if (!["official", "onchain-event"].includes(f[ix.method])) continue;
    if (!["exchange", "sanctioned", "frozen"].includes(f[ix.category])) continue;
    if (!["high", "medium"].includes(f[ix.confidence])) continue;
    return { label: f[ix.label] || f[ix.entity] || f[ix.category], category: f[ix.category], tags: (f[ix.tags] || "").split(";").filter(Boolean), source: f[ix.source] || "", sourceUrl: f[ix.source_url] || "", confidence: f[ix.confidence] === "high" ? "verified" : "likely" };
  }
  return null;
}

function applyOpenSolanaLabel(wallet, label) {
  wallet.externalLabel = label.label;
  wallet.externalTags = label.tags;
  wallet.externalType = label.category;
  wallet.externalSource = label.source;
  wallet.externalSourceUrl = label.sourceUrl;
  wallet.externalConfidence = label.confidence || "verified";
  wallet.identification = "open_labels";
  if (label.category === "exchange") wallet.category = "exchange";
  if (!wallet.userLabel) wallet.label = label.label.slice(0, 40);
}
function normalizeSolscanTags(value) {
  if (Array.isArray(value)) return value.map(tag => String(tag)).filter(Boolean);
  if (typeof value === "string") return value.split(/[,;|]/).map(tag => tag.trim()).filter(Boolean);
  return [];
}

function inferWalletCategory(metadata) {
  const tags = normalizeSolscanTags(metadata?.account_tags).map(tag => tag.toLowerCase());
  const text = tags.join(" ") + " " + String(metadata?.account_type || "").toLowerCase();
  if (/exchange|cex|centralized|custod/.test(text)) return "exchange";
  if (/gambling|casino|betting/.test(text)) return "casino";
  if (/defi|dex|protocol|pool|lending|staking/.test(text)) return "defi";
  if (/payment|processor/.test(text)) return "payment";
  return "unknown";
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

async function setTelegramMiniAppMenu(env, chatId) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setChatMenuButton", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      menu_button: {
        type: "web_app",
        text: "Open App",
        web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" }
      }
    })
  });
}

async function validateTelegramInitData(initData, env) {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (diff !== 0) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user?.id || String(user.id) !== String(env.TELEGRAM_USER_ID)) return null;
  return user;
}

function premiumWelcome() {
  return "◈  LOANSCAMTRACKER\nSMART WALLET MONITORING\n\nYour Solana assets. One clear overview.\n\n●  SYSTEM ONLINE\nAssets monitored: SOL · USDT · USDC";
}

function mainMenuKeyboard() {
  return {
    keyboard: [[{ text: "◈  OPEN LOANSCAMTRACKER", web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" } }]],
    resize_keyboard: true,
    is_persistent: true
  };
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
+Number(w.solUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"";return '<div class="wallet"><div class="walletrow"><button class="btn" data-wallet="'+esc(w.id)+'">'+esc(w.label)+' · Details</button>'+(manage?'<button class="btn danger" data-remove="'+esc(w.id)+'">Remove</button>':"")+'</div><div class="address">'+esc(w.address)+'</div><div class="muted">Identity: <b>'+status.toUpperCase()+'</b>'+(w.externalLabel?' · '+esc(w.externalLabel):"")+(w.externalSource?' · '+esc(w.externalSource):"")+'</div><div class="walletbalances"><span>SOL<b>'+fmt(w.sol)+usd+'</b></span><span>USDT<b>'+fmt(w.usdt)+'</b></span><span>USDC<b>'+fmt(w.usdc)+'</b></span></div></div>';}
function managedWalletMarkup(w){const categoryLabels={unknown:"Unverified",exchange:"Exchange",casino:"Casino / Gambling",defi:"DeFi / Protocol",payment:"Payment Provider",personal:"Personal Wallet",other:"Other"};const source=w.identification==="open_labels"?"Public verified source":w.identification==="solscan"?"Solscan data":w.identification==="manual"?"Manual":w.identification==="no_metadata"?"No Solscan metadata":w.identification==="solscan_detail"?"Solscan account detail":"Not identified";return '<div class="managed-wallet"><div class="managed-top"><div class="managed-title">'+esc(w.label)+'</div><div class="managed-actions"><button class="wallet-copy" data-copy="'+esc(w.address)+'">Copy address</button><button class="btn danger" data-remove="'+esc(w.id)+'">Remove</button></div></div><div class="managed-category">'+esc(categoryLabels[w.category||"unknown"]||"Unverified")+' · '+esc(source)+(w.externalLabel?' · '+esc(w.externalLabel):'')+(w.externalTags&&w.externalTags.length?' · '+esc(w.externalTags.slice(0,3).join(", ")):'')+(w.externalDomain?' · '+esc(w.externalDomain):'')+(w.externalType?' · '+esc(w.externalType):'')+(w.externalSource?' · Source: '+esc(w.externalSource):'')+(w.externalConfidence?' · '+esc(w.externalConfidence)+' confidence':'')+(w.ownerProgram?' · Owner program: '+esc(w.ownerProgram):'')+(w.accountExecutable?' · Executable account':'')+'</div><div class="managed-address">'+esc(w.address)+'</div><div class="managed-balance-grid"><span>SOL<b>'+fmt(w.sol)+'</b></span><span>USDT<b>'+fmt(w.usdt)+'</b></span><span>USDC<b>'+fmt(w.usdc)+'</b></span></div><div style="margin-top:11px"><button class="btn" data-wallet="'+esc(w.id)+'">View wallet activity →</button></div></div>';}
function renderManagedWallets(){const query=document.getElementById("walletSearch").value.trim().toLowerCase();const sort=document.getElementById("walletSort").value;let list=currentWallets.filter(w=>(w.label+" "+w.address).toLowerCase().includes(query));list.sort((a,b)=>sort==="name"?a.label.localeCompare(b.label):Number(b[sort]||0)-Number(a[sort]||0));document.getElementById("walletResults").textContent=list.length+" of "+currentWallets.length+" wallets";document.getElementById("managedWallets").innerHTML=list.map(managedWalletMarkup).join("")||'<div class="empty">No wallets match your search.</div>';}
async function loadDashboard(){
 const dashboardEl=document.getElementById("dashboardWallets"),managedEl=document.getElementById("managedWallets");
 dashboardEl.textContent="Loading wallets…";managedEl.textContent="Loading wallets…";
 try{
  if(!initData)throw new Error("Telegram did not provide login data. Close this window and open the app using the bot menu button.");
  const data=await api("/api/dashboard");currentWallets=data.wallets||[];
  const sum=k=>currentWallets.reduce((s,w)=>s+Number(w[k]||0),0),sol=sum("sol"),usdt=sum("usdt"),usdc=sum("usdc");
  document.getElementById("sol").textContent=fmt(sol)+" SOL";document.getElementById("usdt").textContent=fmt(usdt)+" USDT";document.getElementById("usdc").textContent=fmt(usdc)+" USDC";
  document.getElementById("portfolioNative").textContent=fmt(sol)+" SOL · "+fmt(usdt)+" USDT · "+fmt(usdc)+" USDC";
  const cards=currentWallets.map(w=>walletMarkup(w,false)).join("");
  dashboardEl.innerHTML=cards||'<div class="empty">No wallets added yet. Open Wallets to add one.</div>';
  document.getElementById("walletCount").textContent=currentWallets.length+" tracked addresses";
  document.getElementById("trackedCount").textContent=currentWallets.length;
  renderManagedWallets();
  if(data.portfolioUsd!==null && Number.isFinite(Number(data.portfolioUsd))){
   document.getElementById("portfolioUsd").textContent="$"+Number(data.portfolioUsd).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
   document.getElementById("portfolioHint").textContent="Estimated value · "+(data.marketSource||"Market price");
  }else{
   document.getElementById("portfolioUsd").textContent="USD value unavailable";
   document.getElementById("portfolioHint").textContent="Live price providers are temporarily unavailable.";
  }
 }catch(e){const message=esc(e.message||"Unable to load wallet data.");dashboardEl.innerHTML='<div class="error">'+message+'</div>';managedEl.innerHTML='<div class="error">'+message+'</div>';document.getElementById("walletCount").textContent="Unable to load wallet directory";document.getElementById("portfolioUsd").textContent="Unavailable";document.getElementById("portfolioHint").textContent="Wallet service connection failed.";}
}
async function addWallet(){const address=document.getElementById("newAddress").value.trim(),label=document.getElementById("newLabel").value.trim(),category=document.getElementById("newCategory").value,msg=document.getElementById("addMessage");msg.textContent="Adding wallet…";try{const result=await api("/api/manage",{action:"add",address:address,label:label,category:category});document.getElementById("newAddress").value="";document.getElementById("newLabel").value="";document.getElementById("newCategory").value="unknown";msg.textContent=result.warnings&&result.warnings.length?"Wallet added. "+result.warnings.join(" "):"Wallet added and monitoring initialized.";await loadDashboard();}catch(e){msg.textContent=e.message;}}
async function removeWallet(id){if(!window.confirm("Remove this wallet from tracking?"))return;try{await api("/api/manage",{action:"remove",walletId:id});await loadDashboard();}catch(e){window.alert(e.message);}}
let allActivity=[];
function renderActivity(){
 const query=document.getElementById("activitySearch").value.trim().toLowerCase();
 const walletId=document.getElementById("activityWallet").value;
 const direction=document.getElementById("activityDirection").value;
 const asset=document.getElementById("activityAsset").value;
 const filtered=allActivity.filter(t=>{
  const wallet=currentWallets.find(w=>w.id===t.walletId);
  const searchable=(t.wallet+" "+(wallet?wallet.address:"")).toLowerCase();
  return (!query||searchable.includes(query))&&(walletId==="all"||t.walletId===walletId)&&(direction==="all"||t.direction===direction)&&(asset==="all"||t.symbol===asset);
 });
 document.getElementById("activityCount").textContent=filtered.length+" transactions · "+(walletId==="all"?"All wallets":(currentWallets.find(w=>w.id===walletId)?.label||"Selected wallet"));
 const groups={};
 filtered.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});
 const html=Object.entries(groups).map(([date,items])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+items.map(t=>'<a class="activity-row" href="'+esc(t.url)+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.wallet)+' · '+esc(t.symbol)+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");
 document.getElementById("activityList").innerHTML=html||'<div class="empty">No transactions match these filters.</div>';
}
async function loadActivity(){
 const el=document.getElementById("activityList");el.textContent="Loading transactions…";
 try{
  const d=await api("/api/activity");allActivity=d.activity||[];
  const select=document.getElementById("activityWallet"),previous=select.value||"all";
  select.innerHTML='<option value="all">All wallets</option>'+currentWallets.map(w=>'<option value="'+esc(w.id)+'">'+esc(w.label)+'</option>').join("");
  select.value=currentWallets.some(w=>w.id===previous)?previous:"all";
  renderActivity();
 }catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}
}
function activityMarkup(items){if(!items.length)return '<div class="empty">No transactions found for this wallet.</div>';const groups={};items.forEach(t=>{const date=t.timestamp?new Date(t.timestamp*1000).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}):"Unknown date";(groups[date]||(groups[date]=[])).push(t);});return Object.entries(groups).map(([date,rows])=>'<div class="activity-group"><div class="activity-date">'+esc(date)+'</div><div class="activity-list">'+rows.map(t=>'<a class="activity-row" href="'+esc(t.url||"#")+'" target="_blank" rel="noopener"><div class="activity-icon '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="outgoing"?"↗":"↙")+'</div><div class="activity-main"><div class="activity-wallet">'+esc(t.symbol||"Transfer")+'</div><div class="activity-meta">'+(t.timestamp?new Date(t.timestamp*1000).toLocaleTimeString("en-US",{hour:"2-digit",minute:"2-digit"}):"Time unavailable")+' · '+(t.direction==="incoming"?"Deposit":"Withdrawal")+' · Solscan ↗</div></div><div class="activity-value '+(t.direction==="outgoing"?"out":"in")+'">'+(t.direction==="incoming"?"+":"−")+fmt(t.amount)+' '+esc(t.symbol)+'</div></a>').join("")+'</div></div>').join("");}
async function openWalletDetails(id){const w=currentWallets.find(x=>x.id===id);if(!w)return;document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="walletDetail"));document.querySelectorAll("nav button").forEach(b=>b.classList.remove("active"));document.getElementById("walletDetailCard").innerHTML=walletMarkup(w,false)+'<div class="muted">Solana Mainnet · Monitoring enabled</div>';const el=document.getElementById("walletActivity");el.textContent="Loading wallet transactions…";try{const d=await api("/api/activity",{walletId:id});el.innerHTML=activityMarkup(d.activity||[]);}catch(e){el.innerHTML='<div class="error">'+esc(e.message)+'</div>';}}

async function saveNotifications(){const toggle=document.getElementById("notifyToggle"),enabled=toggle.checked;try{await api("/api/manage",{action:"notifications",enabled:enabled});document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(e){document.getElementById("notifyStatus").textContent=e.message;toggle.checked=!enabled;}}
async function loadNotificationSetting(){try{const d=await api("/api/dashboard"),enabled=d.notificationsEnabled!==false;document.getElementById("notifyToggle").checked=enabled;document.getElementById("notifyStatus").textContent=enabled?"Notifications are enabled.":"Notifications are paused.";}catch(_){}}
["activitySearch","activityWallet","activityDirection","activityAsset"].forEach(id=>{const el=document.getElementById(id);el.addEventListener(id==="activitySearch"?"input":"change",renderActivity);});
document.querySelectorAll("nav button").forEach(button=>button.addEventListener("click",()=>{document.querySelectorAll("nav button").forEach(x=>x.classList.toggle("active",x===button));document.querySelectorAll(".page").forEach(x=>x.classList.toggle("active",x.id===button.dataset.page));if(button.dataset.page==="activity")loadActivity();if(button.dataset.page==="wallets")loadDashboard();}));
document.addEventListener("click",event=>{const copy=event.target.closest("[data-copy]");if(copy){const address=copy.dataset.copy;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(address).then(()=>{copy.textContent="Copied";setTimeout(()=>copy.textContent="Copy address",1400);}).catch(()=>window.prompt("Copy wallet address",address));}else{window.prompt("Copy wallet address",address);}return;}const remove=event.target.closest("[data-remove]");if(remove){removeWallet(remove.dataset.remove);return;}const wallet=event.target.closest("[data-wallet]");if(wallet){openWalletDetails(wallet.dataset.wallet);return;}const refresh=event.target.closest("[data-refresh]");if(refresh){if(refresh.dataset.refresh==="activity")loadActivity();else loadDashboard();}});
document.getElementById("backToWallets").addEventListener("click",()=>{document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id==="wallets"));document.querySelectorAll("nav button").forEach(b=>b.classList.toggle("active",b.dataset.page==="wallets"));});
document.getElementById("refreshWalletActivity").addEventListener("click",()=>{const active=document.getElementById("walletDetailCard").querySelector("[data-wallet]");if(active)openWalletDetails(active.dataset.wallet);});
document.getElementById("walletSearch").addEventListener("input",renderManagedWallets);
document.getElementById("walletSort").addEventListener("change",renderManagedWallets);
document.getElementById("toggleAddWallet").addEventListener("click",()=>{const body=document.getElementById("walletAddForm"),collapsed=body.classList.toggle("collapsed");document.getElementById("toggleAddWallet").setAttribute("aria-expanded",String(!collapsed));document.getElementById("addChevron").textContent=collapsed?"+":"−";});
document.getElementById("addWalletButton").addEventListener("click",addWallet);
document.getElementById("notifyToggle").addEventListener("change",saveNotifications);
window.addEventListener("error",event=>{const el=document.getElementById("dashboardWallets");if(el)el.innerHTML='<div class="error">App error: '+esc(event.message)+'</div>';});
loadDashboard();loadNotificationSetting();setInterval(loadDashboard,60000);
</script></body></html>`; 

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
      body = "◉  MY WALLETS\n\n" + (wallets.length ? wallets.map(w => "▰  " + w.label + "\n" + w.address + "\nWallet ID: " + w.id).join("\n\n") : "No Solana wallets added yet.\n\nUse /addwallet to add your first wallet.");
    } else if (callback.data === "alerts") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      body = "◈  ALERTS & MONITORING\n\n" + (wallets.length ? wallets.map(w => "●  " + w.label + "\nSOL  ·  USDT  ·  USDC\nMonitoring enabled").join("\n\n") : "No wallets are being monitored.");
    } else if (callback.data === "test") {
      body = "✓  TEST NOTIFICATION\n\nTelegram notifications are working correctly.\n\nYour alert channel is ready.";
    } else if (callback.data === "dashboard") {
      const wallets = (await getWallets(env)).filter(w => w.chain === "sol");
      const lines = [];
      for (const wallet of wallets) {
        const native = await getNativeBalance(wallet, env);
        const tokens = await getSolTokenBalances(wallet.address, env);
        lines.push("▰  " + wallet.label + "\n\n◎  SOL       " + formatAmount(Number(native)) + "\n₮  USDT    " + formatAmount(tokens.USDT.amount) + "\n◉  USDC    " + formatAmount(tokens.USDC.amount));
      }
      body = "▦  PORTFOLIO DASHBOARD\n\n" + (lines.length ? lines.join("\n\n────────────\n\n") : "No wallets added yet.\n\nUse /addwallet to get started.");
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
    await setTelegramMiniAppMenu(env, chatId);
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
      lines.push(wallet.label + " (" + wallet.chain + ")\nID: " + wallet.id + "\n" + nativeStatus + "\n" + tokenStatus);
    }
    return sendTelegram(env, chatId, "WalletTracker status\n\n" + lines.join("\n\n"));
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
      const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
      if (notificationsEnabled && previous !== null && previous !== balance) {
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
              const notificationsEnabled = (await env.CRYPTO_TRACKER_KV.get("notifications:" + env.TELEGRAM_USER_ID)) !== "off";
              if (notificationsEnabled && deltaRaw !== 0n && !(await env.CRYPTO_TRACKER_KV.get(dedupeKey))) {
                const delta = Number(deltaRaw) / (10 ** token.decimals);
                const direction = delta > 0 ? "INCOMING " : "OUTGOING ";
                await sendTelegram(env, env.TELEGRAM_USER_ID,
                  (delta > 0 ? "↗  INCOMING " : "↘  OUTGOING ") + symbol +
                  "\n\nWallet\n" + wallet.label +
                  "\n\nAmount\n" + (delta > 0 ? "+" : "") + formatAmount(delta) + " " + symbol +
                  "\n\nNetwork\nSolana" +
                  "\n\nView transaction\nhttps://solscan.io/tx/" + item.signature);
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

async function getMarketPrices(env) {
  const cacheKey = "market-prices:sol-usdt-usdc";
  const now = Date.now();
  const cachedRaw = await env.CRYPTO_TRACKER_KV.get(cacheKey);
  let cached = null;
  try { cached = cachedRaw ? JSON.parse(cachedRaw) : null; } catch {}
  if (cached && now - cached.updatedAt < 60000) {
    return { prices: cached.prices, source: cached.source + " (cached)", updatedAt: cached.updatedAt };
  }

  const requestJson = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { "accept": "application/json" } });
      if (!response.ok) throw new Error("Price provider HTTP " + response.status);
      return await response.json();
    } finally { clearTimeout(timer); }
  };

  try {
    const data = await requestJson("https://api.coingecko.com/api/v3/simple/price?ids=solana,tether,usd-coin&vs_currencies=usd");
    const prices = { sol: Number(data.solana?.usd), usdt: Number(data.tether?.usd), usdc: Number(data["usd-coin"]?.usd) };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "CoinGecko", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("CoinGecko price lookup failed", error?.message || error); }

  try {
    const data = await requestJson("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    const sol = Number(data.price);
    if (Number.isFinite(sol) && sol > 0) {
      const result = { prices: { sol, usdt: 1, usdc: 1 }, source: "Binance SOL/USDT + USD stablecoin peg", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
  } catch (error) { console.warn("Binance price lookup failed", error?.message || error); }

  try {
    const solData = await requestJson("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const prices = { sol: Number(solData.price), usdt: 1, usdc: 1 };
    if (Object.values(prices).every(value => Number.isFinite(value) && value > 0)) {
      const result = { prices, source: "Coinbase Exchange", updatedAt: now };
      await env.CRYPTO_TRACKER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
      return result;
    }
    throw new Error("Coinbase returned invalid ticker prices");
  } catch (error) { console.warn("Coinbase price lookup failed", error?.message || error); }

  if (cached?.prices && Number.isFinite(cached.prices.sol)) {
    return { prices: cached.prices, source: cached.source + " (stale cache)", updatedAt: cached.updatedAt };
  }
  return { prices: null, source: "unavailable", updatedAt: null };
}

async function lookupSolscanWallet(address, env) {
  if (!env.SOLSCAN_API_KEY) return null;
  const headers = { accept: "application/json", token: env.SOLSCAN_API_KEY };
  const base = "https://pro-api.solscan.io/v2.0";
  const metadataResponse = await fetch(base + "/account/metadata?address=" + encodeURIComponent(address), { headers });
  if (metadataResponse.ok) {
    const result = await metadataResponse.json();
    if (!result?.success) {
      const detail = result?.errors?.message || result?.message || "API returned success=false";
      throw new Error("Solscan metadata: " + detail);
    }
    return result.data || null;
  }
  if (metadataResponse.status !== 401 && metadataResponse.status !== 403) {
    if (metadataResponse.status === 404) return null;
    let detail = "";
    try { const body = await metadataResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata HTTP " + metadataResponse.status + (detail ? ": " + detail : ""));
  }

  // Metadata is restricted on some API plans. Try the less descriptive account detail endpoint.
  const detailResponse = await fetch(base + "/account/detail?address=" + encodeURIComponent(address), { headers });
  if (!detailResponse.ok) {
    let detail = "";
    try { const body = await detailResponse.json(); detail = body?.errors?.message || body?.message || ""; } catch {}
    throw new Error("Solscan metadata access restricted (HTTP " + metadataResponse.status + "); account detail fallback HTTP " + detailResponse.status + (detail ? ": " + detail : ""));
  }
  const detailResult = await detailResponse.json();
  if (!detailResult?.success) {
    const detail = detailResult?.errors?.message || detailResult?.message || "API returned success=false";
    throw new Error("Solscan account detail: " + detail);
  }
  const account = detailResult.data || {};
  return {
    account_address: account.account || address,
    account_type: account.type || "unknown",
    owner_program: account.owner_program || "",
    executable: !!account.executable,
    is_oncurve: account.is_oncurve,
    account_tags: [],
    _source: "account_detail"
  };
}

function parseCsvRow(line) { const out=[]; let v="",q=false; for(let i=0;i<line.length;i++){const c=line[i]; if(c==='"'){if(q&&line[i+1]==='"'){v+='"';i++;}else q=!q;}else if(c===","&&!q){out.push(v);v="";}else v+=c;}out.push(v);return out; }

async function lookupOpenSolanaLabel(address, env) {
  const key = "open-solana-labels:v1";
  let csv = await env.CRYPTO_TRACKER_KV.get(key);
  if (!csv) {
    const response = await fetch("https://raw.githubusercontent.com/prettydeath/wallet-attribution/main/data/solana.csv");
    if (!response.ok) throw new Error("Public label source HTTP " + response.status);
    csv = await response.text();
    if (!csv.startsWith("address,network,entity,label,")) throw new Error("Public label source format changed");
    await env.CRYPTO_TRACKER_KV.put(key, csv, { expirationTtl: 21600 });
  }
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const headers = parseCsvRow(lines.shift());
  const ix = Object.fromEntries(headers.map((v, i) => [v.trim(), i]));
  for (const line of lines) {
    const f = parseCsvRow(line);
    if (f[ix.address] !== address || f[ix.network] !== "solana") continue;
    if (!["official", "onchain-event"].includes(f[ix.method])) continue;
    if (!["exchange", "sanctioned", "frozen"].includes(f[ix.category])) continue;
    if (!["high", "medium"].includes(f[ix.confidence])) continue;
    return { label: f[ix.label] || f[ix.entity] || f[ix.category], category: f[ix.category], tags: (f[ix.tags] || "").split(";").filter(Boolean), source: f[ix.source] || "", sourceUrl: f[ix.source_url] || "", confidence: f[ix.confidence] === "high" ? "verified" : "likely" };
  }
  return null;
}

function applyOpenSolanaLabel(wallet, label) {
  wallet.externalLabel = label.label;
  wallet.externalTags = label.tags;
  wallet.externalType = label.category;
  wallet.externalSource = label.source;
  wallet.externalSourceUrl = label.sourceUrl;
  wallet.externalConfidence = label.confidence || "verified";
  wallet.identification = "open_labels";
  if (label.category === "exchange") wallet.category = "exchange";
  if (!wallet.userLabel) wallet.label = label.label.slice(0, 40);
}
function normalizeSolscanTags(value) {
  if (Array.isArray(value)) return value.map(tag => String(tag)).filter(Boolean);
  if (typeof value === "string") return value.split(/[,;|]/).map(tag => tag.trim()).filter(Boolean);
  return [];
}

function inferWalletCategory(metadata) {
  const tags = normalizeSolscanTags(metadata?.account_tags).map(tag => tag.toLowerCase());
  const text = tags.join(" ") + " " + String(metadata?.account_type || "").toLowerCase();
  if (/exchange|cex|centralized|custod/.test(text)) return "exchange";
  if (/gambling|casino|betting/.test(text)) return "casino";
  if (/defi|dex|protocol|pool|lending|staking/.test(text)) return "defi";
  if (/payment|processor/.test(text)) return "payment";
  return "unknown";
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

async function setTelegramMiniAppMenu(env, chatId) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setChatMenuButton", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      menu_button: {
        type: "web_app",
        text: "Open App",
        web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" }
      }
    })
  });
}

async function validateTelegramInitData(initData, env) {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString));
  const calculatedHash = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (diff !== 0) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user?.id || String(user.id) !== String(env.TELEGRAM_USER_ID)) return null;
  return user;
}

function premiumWelcome() {
  return "◈  LOANSCAMTRACKER\nSMART WALLET MONITORING\n\nYour Solana assets. One clear overview.\n\n●  SYSTEM ONLINE\nAssets monitored: SOL · USDT · USDC";
}

function mainMenuKeyboard() {
  return {
    keyboard: [[{ text: "◈  OPEN LOANSCAMTRACKER", web_app: { url: "https://crypto-wallet-tracker.haavard2k12.workers.dev/app" } }]],
    resize_keyboard: true,
    is_persistent: true
  };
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
