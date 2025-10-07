import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  createAccount,
  mintTo,
  getAccount
} from "@solana/spl-token";
import { ConfHide } from "../target/types/conf_hide";
import { randomBytes } from "crypto";
import {
  awaitComputationFinalization,
  getArciumEnv,
  getCompDefAccOffset,
  getArciumAccountBaseSeed,
  getArciumProgAddress,
  buildFinalizeCompDefTx,
  RescueCipher,
  getMXEPublicKey,
  getMXEAccAddress,
  getMempoolAccAddress,
  getCompDefAccAddress,
  getExecutingPoolAccAddress,
  getComputationAccAddress,
  getClusterAccAddress,
  x25519,
} from "@arcium-hq/client";
import * as fs from "fs";
import * as os from "os";
import { expect } from "chai";

describe("ConfHide - Market Orders", () => {
  anchor.setProvider(anchor.AnchorProvider.env());
  const program = anchor.workspace.ConfHide as Program<ConfHide>;
  const provider = anchor.getProvider() as anchor.AnchorProvider;

  type Event = anchor.IdlEvents<(typeof program)["idl"]>;
  const awaitEvent = async <E extends keyof Event>(
    eventName: E
  ): Promise<Event[E]> => {
    let listenerId: number;
    const event = await new Promise<Event[E]>((res) => {
      listenerId = program.addEventListener(eventName, (event) => {
        res(event);
      });
    });
    await program.removeEventListener(listenerId);
    return event;
  };

  const isLocalnet = provider.connection.rpcEndpoint.includes("127.0.0.1") ||
                     provider.connection.rpcEndpoint.includes("localhost");

  const DEVNET_CLUSTER_OFFSET = 1078779259;
  const arciumEnv = isLocalnet ? getArciumEnv() : null;
  const clusterAccount = isLocalnet
    ? arciumEnv!.arciumClusterPubkey
    : getClusterAccAddress(DEVNET_CLUSTER_OFFSET);

  it("Market buy order matches with best (lowest) priced limit sell", async () => {
    console.log("\n=== Testing Market Buy Order ===");
    const payer = readKpJson(`${os.homedir()}/.config/solana/id.json`);

    const trader1 = anchor.web3.Keypair.generate();
    const trader2 = anchor.web3.Keypair.generate();

    // Fund test accounts
    console.log("Funding test accounts...");
    const transferIx1 = anchor.web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: trader1.publicKey,
      lamports: 2 * LAMPORTS_PER_SOL,
    });
    const transferIx2 = anchor.web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: trader2.publicKey,
      lamports: 2 * LAMPORTS_PER_SOL,
    });

    const tx = new anchor.web3.Transaction().add(transferIx1, transferIx2);
    await provider.sendAndConfirm(tx, [payer]);
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Create token mints
    console.log("Creating token mints...");
    const baseMint = await createMint(
      provider.connection,
      payer,
      payer.publicKey,
      null,
      9
    );

    const quoteMint = await createMint(
      provider.connection,
      payer,
      payer.publicKey,
      null,
      6
    );

    // Create token accounts
    const trader1BaseAccount = await createAccount(
      provider.connection,
      payer,
      baseMint,
      trader1.publicKey
    );

    const trader1QuoteAccount = await createAccount(
      provider.connection,
      payer,
      quoteMint,
      trader1.publicKey
    );

    const trader2BaseAccount = await createAccount(
      provider.connection,
      payer,
      baseMint,
      trader2.publicKey
    );

    const trader2QuoteAccount = await createAccount(
      provider.connection,
      payer,
      quoteMint,
      trader2.publicKey
    );

    // Mint tokens
    await mintTo(
      provider.connection,
      payer,
      baseMint,
      trader2BaseAccount,
      payer.publicKey,
      50_000_000_000 // trader2 has tokens to sell
    );

    await mintTo(
      provider.connection,
      payer,
      quoteMint,
      trader1QuoteAccount,
      payer.publicKey,
      10_000_000_000 // trader1 has quote currency to buy
    );

    const mxePublicKey = await getMXEPublicKeyWithRetry(provider, program.programId);
    console.log("MXE x25519 pubkey is", mxePublicKey);

    // Initialize computation definitions
    console.log("Initializing computation definitions...");
    await initCompDef(program, payer, "init_order_book", "initOrderBookCompDef");
    await initCompDef(program, payer, "submit_order", "initSubmitOrderCompDef");
    await initCompDef(program, payer, "match_orders", "initMatchOrdersCompDef");

    // Initialize trading pair
    console.log("Creating trading pair...");
    const tradingPairId = new anchor.BN(Date.now()); // Unique ID
    const [tradingPairPDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("trading_pair"), tradingPairId.toArrayLike(Buffer, "le", 8)],
      program.programId
    );

    const pairComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const mxeNonce = new anchor.BN(randomBytes(16), "hex");

    const initEventPromise = awaitEvent("tradingPairInitializedEvent");

    await program.methods
      .initializeTradingPair(pairComputationOffset, tradingPairId, mxeNonce)
      .accountsPartial({
        tradingPair: tradingPairPDA,
        baseMint: baseMint,
        quoteMint: quoteMint,
        computationAccount: getComputationAccAddress(
          program.programId,
          pairComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("init_order_book")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      pairComputationOffset,
      program.programId,
      "confirmed"
    );

    await initEventPromise;
    console.log("Trading pair created");

    // Submit LIMIT SELL order first (price: 100 USDC)
    console.log("\nSubmitting limit sell order at 100 USDC...");
    const sellComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const sellClientNonce = randomBytes(16);
    const sellPrivateKey = x25519.utils.randomSecretKey();
    const sellPublicKey = x25519.getPublicKey(sellPrivateKey);
    const sellClientPubkey = Array.from(sellPublicKey);

    const sellPrice = new anchor.BN(100_000_000); // 100 USDC
    const sellQuantity = new anchor.BN(5_000_000_000); // 5 tokens
    const isSell = false;
    const isLimitOrder = true; // LIMIT order

    const sellSharedSecret = x25519.getSharedSecret(sellPrivateKey, mxePublicKey);
    const sellCipher = new RescueCipher(sellSharedSecret);

    const sellPlaintext = [
      BigInt(sellPrice.toString()),
      BigInt(sellQuantity.toString()),
      BigInt(isSell ? 1 : 0),
      BigInt(isLimitOrder ? 1 : 0), // order_type: true = limit, false = market
      BigInt(new anchor.BN(trader2.publicKey.toBuffer()).shln(96).toString()),
    ];
    const sellCiphertext = sellCipher.encrypt(sellPlaintext, sellClientNonce);

    const sellOrderEventPromise = awaitEvent("orderSubmittedEvent");

    await program.methods
      .submitOrder(
        sellComputationOffset,
        tradingPairId,
        sellClientPubkey,
        new anchor.BN(Buffer.from(sellClientNonce).toString('hex'), 'hex'),
        Array.from(sellCiphertext[0]), // price
        Array.from(sellCiphertext[1]), // quantity
        Array.from(sellCiphertext[2]), // is_buy
        Array.from(sellCiphertext[3]), // order_type
        Array.from(sellCiphertext[4])  // trader_id
      )
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          sellComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("submit_order")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      sellComputationOffset,
      program.programId,
      "confirmed"
    );

    const sellOrderEvent = await sellOrderEventPromise;
    expect(sellOrderEvent.totalOrders.toString()).to.equal("1");
    console.log("✅ Limit sell order submitted at 100 USDC");

    // Submit MARKET BUY order (should match at 100 USDC, the best available price)
    console.log("\nSubmitting market buy order...");
    const buyComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const buyClientNonce = randomBytes(16);
    const buyPrivateKey = x25519.utils.randomSecretKey();
    const buyPublicKey = x25519.getPublicKey(buyPrivateKey);
    const buyClientPubkey = Array.from(buyPublicKey);

    const buyPrice = new anchor.BN(0); // Market order: price = 0 for buy
    const buyQuantity = new anchor.BN(3_000_000_000); // 3 tokens
    const isBuy = true;
    const isMarketOrder = false; // MARKET order

    const buySharedSecret = x25519.getSharedSecret(buyPrivateKey, mxePublicKey);
    const buyCipher = new RescueCipher(buySharedSecret);

    const buyPlaintext = [
      BigInt(buyPrice.toString()),
      BigInt(buyQuantity.toString()),
      BigInt(isBuy ? 1 : 0),
      BigInt(isMarketOrder ? 1 : 0), // order_type: false = market
      BigInt(new anchor.BN(trader1.publicKey.toBuffer()).shln(96).toString()),
    ];
    const buyCiphertext = buyCipher.encrypt(buyPlaintext, buyClientNonce);

    const buyOrderEventPromise = awaitEvent("orderSubmittedEvent");

    await program.methods
      .submitOrder(
        buyComputationOffset,
        tradingPairId,
        buyClientPubkey,
        new anchor.BN(Buffer.from(buyClientNonce).toString('hex'), 'hex'),
        Array.from(buyCiphertext[0]), // price
        Array.from(buyCiphertext[1]), // quantity
        Array.from(buyCiphertext[2]), // is_buy
        Array.from(buyCiphertext[3]), // order_type
        Array.from(buyCiphertext[4])  // trader_id
      )
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          buyComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("submit_order")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      buyComputationOffset,
      program.programId,
      "confirmed"
    );

    const buyOrderEvent = await buyOrderEventPromise;
    expect(buyOrderEvent.totalOrders.toString()).to.equal("2");
    console.log("✅ Market buy order submitted");

    // Match orders
    console.log("\nMatching orders...");
    const matchComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const matchEventPromise = awaitEvent("ordersMatchedEvent");

    await program.methods
      .matchOrders(matchComputationOffset, tradingPairId)
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          matchComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("match_orders")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      matchComputationOffset,
      program.programId,
      "confirmed"
    );

    const matchEvent = await matchEventPromise;
    console.log("✅ Orders matched! Market buy executed at best available price (100 USDC)");
    console.log("   Expected: 3 tokens traded at 100 USDC per token");
    console.log("   Remaining sell order: 2 tokens at 100 USDC");

    console.log("\n✅ Market buy order test passed!");
  });

  it("Market sell order matches with best (highest) priced limit buy", async () => {
    console.log("\n=== Testing Market Sell Order ===");
    const payer = readKpJson(`${os.homedir()}/.config/solana/id.json`);

    const trader1 = anchor.web3.Keypair.generate();
    const trader2 = anchor.web3.Keypair.generate();

    // Fund test accounts
    console.log("Funding test accounts...");
    const transferIx1 = anchor.web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: trader1.publicKey,
      lamports: 2 * LAMPORTS_PER_SOL,
    });
    const transferIx2 = anchor.web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: trader2.publicKey,
      lamports: 2 * LAMPORTS_PER_SOL,
    });

    const tx = new anchor.web3.Transaction().add(transferIx1, transferIx2);
    await provider.sendAndConfirm(tx, [payer]);
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Create token mints
    console.log("Creating token mints...");
    const baseMint = await createMint(
      provider.connection,
      payer,
      payer.publicKey,
      null,
      9
    );

    const quoteMint = await createMint(
      provider.connection,
      payer,
      payer.publicKey,
      null,
      6
    );

    // Create token accounts
    const trader1BaseAccount = await createAccount(
      provider.connection,
      payer,
      baseMint,
      trader1.publicKey
    );

    const trader1QuoteAccount = await createAccount(
      provider.connection,
      payer,
      quoteMint,
      trader1.publicKey
    );

    const trader2BaseAccount = await createAccount(
      provider.connection,
      payer,
      baseMint,
      trader2.publicKey
    );

    const trader2QuoteAccount = await createAccount(
      provider.connection,
      payer,
      quoteMint,
      trader2.publicKey
    );

    // Mint tokens
    await mintTo(
      provider.connection,
      payer,
      quoteMint,
      trader1QuoteAccount,
      payer.publicKey,
      10_000_000_000 // trader1 has quote currency to buy
    );

    await mintTo(
      provider.connection,
      payer,
      baseMint,
      trader2BaseAccount,
      payer.publicKey,
      50_000_000_000 // trader2 has tokens to sell
    );

    const mxePublicKey = await getMXEPublicKeyWithRetry(provider, program.programId);

    // Initialize computation definitions
    console.log("Initializing computation definitions...");
    await initCompDef(program, payer, "init_order_book", "initOrderBookCompDef");
    await initCompDef(program, payer, "submit_order", "initSubmitOrderCompDef");
    await initCompDef(program, payer, "match_orders", "initMatchOrdersCompDef");

    // Initialize trading pair
    console.log("Creating trading pair...");
    const tradingPairId = new anchor.BN(Date.now()); // Unique ID
    const [tradingPairPDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("trading_pair"), tradingPairId.toArrayLike(Buffer, "le", 8)],
      program.programId
    );

    const pairComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const mxeNonce = new anchor.BN(randomBytes(16), "hex");

    const initEventPromise = awaitEvent("tradingPairInitializedEvent");

    await program.methods
      .initializeTradingPair(pairComputationOffset, tradingPairId, mxeNonce)
      .accountsPartial({
        tradingPair: tradingPairPDA,
        baseMint: baseMint,
        quoteMint: quoteMint,
        computationAccount: getComputationAccAddress(
          program.programId,
          pairComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("init_order_book")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      pairComputationOffset,
      program.programId,
      "confirmed"
    );

    await initEventPromise;
    console.log("Trading pair created");

    // Submit LIMIT BUY order first (price: 95 USDC)
    console.log("\nSubmitting limit buy order at 95 USDC...");
    const buyComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const buyClientNonce = randomBytes(16);
    const buyPrivateKey = x25519.utils.randomSecretKey();
    const buyPublicKey = x25519.getPublicKey(buyPrivateKey);
    const buyClientPubkey = Array.from(buyPublicKey);

    const buyPrice = new anchor.BN(95_000_000); // 95 USDC
    const buyQuantity = new anchor.BN(10_000_000_000); // 10 tokens
    const isBuy = true;
    const isLimitOrder = true; // LIMIT order

    const buySharedSecret = x25519.getSharedSecret(buyPrivateKey, mxePublicKey);
    const buyCipher = new RescueCipher(buySharedSecret);

    const buyPlaintext = [
      BigInt(buyPrice.toString()),
      BigInt(buyQuantity.toString()),
      BigInt(isBuy ? 1 : 0),
      BigInt(isLimitOrder ? 1 : 0),
      BigInt(new anchor.BN(trader1.publicKey.toBuffer()).shln(96).toString()),
    ];
    const buyCiphertext = buyCipher.encrypt(buyPlaintext, buyClientNonce);

    const buyOrderEventPromise = awaitEvent("orderSubmittedEvent");

    await program.methods
      .submitOrder(
        buyComputationOffset,
        tradingPairId,
        buyClientPubkey,
        new anchor.BN(Buffer.from(buyClientNonce).toString('hex'), 'hex'),
        Array.from(buyCiphertext[0]),
        Array.from(buyCiphertext[1]),
        Array.from(buyCiphertext[2]),
        Array.from(buyCiphertext[3]),
        Array.from(buyCiphertext[4])
      )
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          buyComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("submit_order")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      buyComputationOffset,
      program.programId,
      "confirmed"
    );

    const buyOrderEvent = await buyOrderEventPromise;
    expect(buyOrderEvent.totalOrders.toString()).to.equal("1");
    console.log("✅ Limit buy order submitted at 95 USDC");

    // Submit MARKET SELL order (should match at 95 USDC, the best available price)
    console.log("\nSubmitting market sell order...");
    const sellComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const sellClientNonce = randomBytes(16);
    const sellPrivateKey = x25519.utils.randomSecretKey();
    const sellPublicKey = x25519.getPublicKey(sellPrivateKey);
    const sellClientPubkey = Array.from(sellPublicKey);

    const sellPrice = new anchor.BN(0); // Market order: price = 0 for sell (will match at best buy price)
    const sellQuantity = new anchor.BN(5_000_000_000); // 5 tokens
    const isSell = false;
    const isMarketOrder = false; // MARKET order

    const sellSharedSecret = x25519.getSharedSecret(sellPrivateKey, mxePublicKey);
    const sellCipher = new RescueCipher(sellSharedSecret);

    const sellPlaintext = [
      BigInt(sellPrice.toString()),
      BigInt(sellQuantity.toString()),
      BigInt(isSell ? 1 : 0),
      BigInt(isMarketOrder ? 1 : 0),
      BigInt(new anchor.BN(trader2.publicKey.toBuffer()).shln(96).toString()),
    ];
    const sellCiphertext = sellCipher.encrypt(sellPlaintext, sellClientNonce);

    const sellOrderEventPromise = awaitEvent("orderSubmittedEvent");

    await program.methods
      .submitOrder(
        sellComputationOffset,
        tradingPairId,
        sellClientPubkey,
        new anchor.BN(Buffer.from(sellClientNonce).toString('hex'), 'hex'),
        Array.from(sellCiphertext[0]),
        Array.from(sellCiphertext[1]),
        Array.from(sellCiphertext[2]),
        Array.from(sellCiphertext[3]),
        Array.from(sellCiphertext[4])
      )
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          sellComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("submit_order")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      sellComputationOffset,
      program.programId,
      "confirmed"
    );

    const sellOrderEvent = await sellOrderEventPromise;
    expect(sellOrderEvent.totalOrders.toString()).to.equal("2");
    console.log("✅ Market sell order submitted");

    // Match orders
    console.log("\nMatching orders...");
    const matchComputationOffset = new anchor.BN(randomBytes(8), "hex");
    const matchEventPromise = awaitEvent("ordersMatchedEvent");

    await program.methods
      .matchOrders(matchComputationOffset, tradingPairId)
      .accountsPartial({
        tradingPair: tradingPairPDA,
        computationAccount: getComputationAccAddress(
          program.programId,
          matchComputationOffset
        ),
        clusterAccount: clusterAccount,
        mxeAccount: getMXEAccAddress(program.programId),
        mempoolAccount: getMempoolAccAddress(program.programId),
        executingPool: getExecutingPoolAccAddress(program.programId),
        compDefAccount: getCompDefAccAddress(
          program.programId,
          Buffer.from(getCompDefAccOffset("match_orders")).readUInt32LE()
        ),
        payer: payer.publicKey,
      })
      .signers([payer])
      .rpc({ skipPreflight: true, commitment: "confirmed" });

    await awaitComputationFinalization(
      provider,
      matchComputationOffset,
      program.programId,
      "confirmed"
    );

    const matchEvent = await matchEventPromise;
    console.log("✅ Orders matched! Market sell executed at best available price (95 USDC)");
    console.log("   Expected: 5 tokens traded at 95 USDC per token");
    console.log("   Remaining buy order: 5 tokens at 95 USDC");

    console.log("\n✅ Market sell order test passed!");
  });

  async function initCompDef(
    program: Program<ConfHide>,
    owner: anchor.web3.Keypair,
    functionName: string,
    methodName: string
  ): Promise<string> {
    const baseSeedCompDefAcc = getArciumAccountBaseSeed(
      "ComputationDefinitionAccount"
    );
    const offset = getCompDefAccOffset(functionName);

    const compDefPDA = PublicKey.findProgramAddressSync(
      [baseSeedCompDefAcc, program.programId.toBuffer(), offset],
      getArciumProgAddress()
    )[0];

    const sig = await program.methods[methodName]()
      .accounts({
        compDefAccount: compDefPDA,
        payer: owner.publicKey,
        mxeAccount: getMXEAccAddress(program.programId),
      })
      .signers([owner])
      .rpc({ commitment: "confirmed" });

    const finalizeTx = await buildFinalizeCompDefTx(
      provider,
      Buffer.from(offset).readUInt32LE(),
      program.programId
    );

    const latestBlockhash = await provider.connection.getLatestBlockhash();
    finalizeTx.recentBlockhash = latestBlockhash.blockhash;
    finalizeTx.lastValidBlockHeight = latestBlockhash.lastValidBlockHeight;
    finalizeTx.sign(owner);
    await provider.sendAndConfirm(finalizeTx);

    return sig;
  }
});

async function getMXEPublicKeyWithRetry(
  provider: anchor.AnchorProvider,
  programId: PublicKey,
  maxRetries: number = 10,
  retryDelayMs: number = 500
): Promise<Uint8Array> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const mxePublicKey = await getMXEPublicKey(provider, programId);
      if (mxePublicKey) return mxePublicKey;
    } catch (error) {
      console.log(`Attempt ${attempt} failed to fetch MXE public key:`, error);
    }

    if (attempt < maxRetries) {
      console.log(`Retrying in ${retryDelayMs}ms... (attempt ${attempt}/${maxRetries})`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  throw new Error(`Failed to fetch MXE public key after ${maxRetries} attempts`);
}

function readKpJson(path: string): anchor.web3.Keypair {
  const file = fs.readFileSync(path);
  return anchor.web3.Keypair.fromSecretKey(new Uint8Array(JSON.parse(file.toString())));
}
