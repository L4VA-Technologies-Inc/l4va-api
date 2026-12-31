import { beforeAll, describe, expect, it } from '@jest/globals';
import {
  Constr,
  Data,
  Emulator,
  Lucid,
  fromText,
  generateEmulatorAccountFromPrivateKey,
  mintingPolicyToId,
  scriptFromNative,
  validatorToAddress,
  validatorToRewardAddress,
  type LucidEvolution,
  type Script,
  type TxBuilder,
  type UTxO,
  type EmulatorAccount,
  getAddressDetails,
} from '@lucid-evolution/lucid';

import { encodePythRedeemer, toCborHex } from '../vault/liquid-vault.codec';
import { pythPrice, fracAdd, fracSub, frac, type Frac } from '../vault/liquid-vault.math';

import { basketDeployment, type BasketDeployment } from './basket-scripts';
import {
  BasketState,
  VOID,
  encodeBasketMintAction,
  encodeBasketState,
  encodeRebalanceAction,
  encodeTradeAction,
  encodeTreasuryAction,
} from './basket.codec';
import { basketNav, quoteBasketBuy, quoteBasketRebalance, quoteBasketRedeem, quoteInKind } from './basket.math';

/**
 * The compiled basket contract on a local ledger: real scripts, datums, quotes and execution costs.
 * Only Pyth is replaced: an always-true withdraw script and self-made updates (its signature check is
 * Pyth's code, not ours).
 */
const YES: Script = { type: 'PlutusV3', script: '5101010023259800a518a4d136564004ae69' };
const XAU = 3_630_005n;
const ADA = 12_591_105n;
const HOUR = 3_600_000;
/** The script said no (not a coin selection or balancing problem). */
const REFUSED = /failed script execution/;

const le = (n: bigint, size: number): string => {
  let v = n < 0n ? n + (1n << BigInt(size * 8)) : n;
  let out = '';
  for (let i = 0; i < size; i++, v >>= 8n)
    out += Number(v & 255n)
      .toString(16)
      .padStart(2, '0');
  return out;
};

/** Pyth "solana" message: price, exponent, confidence, session, feed time (as testkit.ak). */
function pythMessage(tsMs: number, feeds: { id: number; price: bigint; exp: number; conf: bigint }[]): string {
  const us = BigInt(tsMs) * 1000n;
  const body = feeds
    .map(
      f =>
        `${le(BigInt(f.id), 4)}05` +
        `00${le(f.price, 8)}04${le(BigInt(f.exp), 2)}05${le(f.conf, 8)}09${le(0n, 2)}0c01${le(us, 8)}`
    )
    .join('');
  const payload = `75d3c793${le(us, 8)}03${le(BigInt(feeds.length), 1)}${body}`;
  return `b9011a82${'00'.repeat(96)}${le(BigInt(payload.length / 2), 2)}${payload}`;
}

describe('basket vault on the emulator', () => {
  let emulator: Emulator;
  let lucid: LucidEvolution;
  let d: BasketDeployment;
  let state: BasketState;
  let admin: EmulatorAccount, approver: EmulatorAccount, user: EmulatorAccount, desk: EmulatorAccount;
  let refs: UTxO[];
  let pythRef: UTxO;
  let goldUnit: string, usdcxUnit: string, vtUnit: string, stateUnit: string;
  const key = (a: EmulatorAccount): string => getAddressDetails(a.address).paymentCredential!.hash;

  const as = (a: EmulatorAccount): void => lucid.selectWallet.fromPrivateKey(a.privateKey);
  const send = async (tx: TxBuilder, signers: EmulatorAccount[]): Promise<string> => {
    const done = await tx.complete();
    let signing = done.sign.withPrivateKey(signers[0].privateKey);
    for (const s of signers.slice(1)) signing = signing.sign.withPrivateKey(s.privateKey);
    const hash = await (await signing.complete()).submit();
    emulator.awaitBlock(1);
    return hash;
  };
  const treasury = (): Promise<UTxO> => lucid.utxoByUnit(stateUnit);
  const held = (u: UTxO): bigint[] => [u.assets[goldUnit] ?? 0n, u.assets.lovelace];
  const mids = [pythPrice(XAU, -3), pythPrice(ADA, -8)];
  const edge = (f: (a: Frac, b: Frac) => Frac): Frac[] => [
    f(mids[0], frac(1n, 1000n)),
    f(mids[1], frac(1n, 10n ** 8n)),
  ];

  /** Treasury in -> out with `next`, next to a logic script. */
  const move = (
    u: UTxO,
    next: BasketState,
    delta: Record<string, bigint>,
    action: 'UseTrade' | 'UseRebalance' | 'UseAdmin'
  ): TxBuilder => {
    const value = { ...u.assets };
    for (const [k, v] of Object.entries(delta)) value[k] = (value[k] ?? 0n) + v;
    for (const k of Object.keys(value)) if (value[k] === 0n) delete value[k];
    return lucid
      .newTx()
      .collectFrom([u], toCborHex(encodeTreasuryAction(action)))
      .readFrom(refs)
      .pay.ToContract(d.treasuryAddress, { kind: 'inline', value: toCborHex(encodeBasketState(next)) }, value);
  };
  const reward = (s: Script): string => validatorToRewardAddress('Custom', s);
  const withPyth = (tx: TxBuilder, usdc = 100_000_000n): TxBuilder =>
    tx
      .readFrom([pythRef])
      .withdraw(
        reward(YES),
        0n,
        toCborHex(
          encodePythRedeemer([
            pythMessage(emulator.now() - 5_000, [
              { id: 346, price: XAU, exp: -3, conf: 1n },
              { id: 16, price: ADA, exp: -8, conf: 1n },
              { id: 7, price: usdc, exp: -8, conf: 10_000n },
            ]),
          ])
        )
      )
      .attach.WithdrawalValidator(YES)
      .validFrom(emulator.now() - 20_000)
      .validTo(emulator.now() + 40_000);
  const vtMint = (tx: TxBuilder, n: bigint): TxBuilder =>
    tx.mintAssets({ [vtUnit]: n }, toCborHex(encodeBasketMintAction({ type: 'Trade' })));
  const feeOut = (tx: TxBuilder, fee: bigint, tag = d.hashes.mint): TxBuilder =>
    tx.pay.ToAddressWithData(desk.address, { kind: 'inline', value: Data.to(tag) }, { [usdcxUnit]: fee });

  beforeAll(async () => {
    const wallet = (): EmulatorAccount => generateEmulatorAccountFromPrivateKey({ lovelace: 200_000_000_000n });
    [admin, approver, user, desk] = [wallet(), wallet(), wallet(), wallet()];
    emulator = new Emulator([admin, approver, user, desk]);
    lucid = await Lucid(emulator, 'Custom');
    emulator.awaitSlot(100);

    // Tokens, the fake Pyth state, and a seed.
    as(admin);
    const native = scriptFromNative({ type: 'sig', keyHash: key(admin) });
    const token = mintingPolicyToId(native);
    goldUnit = token + fromText('GOLD');
    usdcxUnit = token + fromText('USDCx');
    const pythState = token + fromText('Pyth State');
    const pythDatum = Data.to(
      new Constr(0, [new Constr(0, ['', 0n, '', 0n]), new Map(), new Map(), mintingPolicyToId(YES)]) as never
    );
    const yesAddress = validatorToAddress('Custom', YES);
    const setup = await send(
      lucid
        .newTx()
        .mintAssets({ [goldUnit]: 1_000n, [usdcxUnit]: 10n ** 12n, [pythState]: 1n })
        .attach.MintingPolicy(native)
        .addSignerKey(key(admin))
        .pay.ToContract(yesAddress, { kind: 'inline', value: pythDatum }, { [pythState]: 1n })
        .pay.ToAddress(user.address, { [usdcxUnit]: 10n ** 11n })
        .pay.ToAddress(desk.address, { [usdcxUnit]: 10n ** 11n, [goldUnit]: 500n })
        .pay.ToAddress(admin.address, { lovelace: 10_000_000n }),
      [admin]
    );
    pythRef = await lucid.utxoByUnit(pythState);
    const seed = (await lucid.utxosAt(admin.address)).find(
      u => u.txHash === setup && u.assets.lovelace === 10_000_000n
    )!;
    d = basketDeployment({ txHash: seed.txHash, outputIndex: seed.outputIndex }, 'preprod');
    vtUnit = d.hashes.mint + fromText('TBSKT');
    stateUnit = d.hashes.mint + fromText('state');

    const others = async (): Promise<void> =>
      lucid.selectWallet.fromAddress(
        admin.address,
        (await lucid.utxosAt(admin.address)).filter(
          u => !u.scriptRef && `${u.txHash}#${u.outputIndex}` !== `${seed.txHash}#${seed.outputIndex}`
        )
      );
    const names = ['mint', 'treasury', 'admin', 'trade', 'rebalance'] as const;
    for (const group of [names.slice(0, 3), names.slice(3, 4), names.slice(4)]) {
      await others();
      let tx = lucid.newTx();
      for (const k of group) tx = tx.pay.ToAddressWithData(yesAddress, undefined, {}, d.scripts[k]);
      await send(tx, [admin]);
    }
    refs = (await lucid.utxosAt(yesAddress)).filter(u => u.scriptRef);
    await others();
    let reg = lucid.newTx().readFrom(refs).attach.CertificateValidator(YES);
    for (const s of [d.scripts.trade, d.scripts.rebalance, d.scripts.admin, YES]) {
      reg = reg.register.Stake(reward(s), toCborHex(VOID));
    }
    await send(reg, [admin]);

    state = {
      config: {
        assets: [
          {
            policy: token,
            name: fromText('GOLD'),
            feed: 346n,
            unitNum: 10_000n,
            unitDen: 311_035n,
            rejectClosedMarket: true,
          },
          { policy: '', name: '', feed: 16n, unitNum: 1n, unitDen: 1_000_000n, rejectClosedMarket: false },
        ],
        usdcxPolicy: token,
        usdcxName: fromText('USDCx'),
        usdcxFeed: 7n,
        pythId: token,
        vtName: fromText('TBSKT'),
        trade: d.hashes.trade,
        rebalance: d.hashes.rebalance,
        adminLogic: d.hashes.admin,
      },
      admin: key(admin),
      approver: key(approver),
      vtSupply: 28_000_000_000n,
      feeBps: 100n,
      feeAddress: {
        payment: { type: 'key', hash: key(desk) },
        stake: getAddressDetails(desk.address).stakeCredential
          ? { type: 'key', hash: getAddressDetails(desk.address).stakeCredential!.hash }
          : undefined,
      },
      pausedUntil: 0n,
      maxAgeMs: 55_000n,
      maxValidityMs: 300_000n,
      rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
      maxWeights: [10_000n, 10_000n],
      lastRebalanceMs: 0n,
    };
    const init = (s: BasketState): TxBuilder =>
      lucid
        .newTx()
        .collectFrom([seed])
        .readFrom(refs)
        .mintAssets(
          { [stateUnit]: 1n, [vtUnit]: s.vtSupply },
          toCborHex(encodeBasketMintAction({ type: 'Init', initialVt: s.vtSupply }))
        )
        .pay.ToContract(
          d.treasuryAddress,
          { kind: 'inline', value: toCborHex(encodeBasketState(s)) },
          { [stateUnit]: 1n, [goldUnit]: 100n, [usdcxUnit]: 10_000_000_000n, lovelace: 50_000_000_000n }
        )
        .pay.ToAddress(user.address, { [vtUnit]: s.vtSupply })
        .addSignerKey(key(admin))
        .addSignerKey(key(approver));
    await others();
    // 300 typed instead of 300000: refused at Init.
    await expect(init({ ...state, maxValidityMs: 300n }).complete()).rejects.toThrow(REFUSED);
    await send(init(state), [admin, approver]);
  }, 120_000);

  it('buys with a tagged fee, and refuses an untagged fee or a depegged USDC', async () => {
    as(user);
    const u = await treasury();
    const nav = basketNav(state.config.assets, held(u), edge(fracAdd), u.assets[usdcxUnit]);
    const q = quoteBasketBuy(100_000_001n, nav, state.vtSupply, state.feeBps);
    expect(q.fee).toBe(1_000_001n);
    const next = { ...state, vtSupply: state.vtSupply + q.vtOut };
    const buy = (usdc?: bigint, tag?: string): TxBuilder =>
      feeOut(
        withPyth(
          vtMint(move(u, next, { [usdcxUnit]: 100_000_001n }, 'UseTrade'), q.vtOut).withdraw(
            reward(d.scripts.trade),
            0n,
            toCborHex(encodeTradeAction('Buy'))
          ),
          usdc
        ),
        q.fee,
        tag
      );
    await expect(buy(undefined, 'aa'.repeat(28)).complete()).rejects.toThrow(REFUSED);
    await expect(buy(98_000_000n).complete()).rejects.toThrow(REFUSED);
    await send(buy(), [user]);
    state = next;
  }, 60_000);

  it('redeems for USDCx', async () => {
    as(user);
    const u = await treasury();
    const nav = basketNav(state.config.assets, held(u), edge(fracSub), u.assets[usdcxUnit]);
    const q = quoteBasketRedeem(50_000_000n, nav, state.vtSupply, state.feeBps, u.assets[usdcxUnit]);
    const next = { ...state, vtSupply: state.vtSupply - 50_000_000n };
    await send(
      feeOut(
        withPyth(
          vtMint(move(u, next, { [usdcxUnit]: -q.gross }, 'UseTrade'), -50_000_000n).withdraw(
            reward(d.scripts.trade),
            0n,
            toCborHex(encodeTradeAction('Redeem'))
          )
        ),
        q.fee
      ),
      [user]
    );
    state = next;
  }, 60_000);

  it('rebalances only with admin and approver', async () => {
    as(desk);
    const u = await treasury();
    const q = quoteBasketRebalance({
      side: 'sell',
      index: 0,
      units: 10n,
      assets: state.config.assets,
      held: held(u),
      usdcxHeld: u.assets[usdcxUnit],
      mids,
      ...state.rebalance,
      maxWeightsBps: state.maxWeights,
    });
    const from = emulator.now() - 20_000;
    const next = { ...state, lastRebalanceMs: BigInt(from) };
    const trade = (): TxBuilder =>
      withPyth(
        move(u, next, { [goldUnit]: -10n, [usdcxUnit]: q.usdcx }, 'UseRebalance').withdraw(
          reward(d.scripts.rebalance),
          0n,
          toCborHex(encodeRebalanceAction(0))
        )
      ).addSignerKey(key(admin));
    await expect(trade().complete()).rejects.toThrow(REFUSED);
    await send(trade().addSignerKey(key(approver)), [desk, admin, approver]);
    state = next;
  }, 60_000);

  const adminTx = async (next: BasketState, signers: EmulatorAccount[]): Promise<TxBuilder> => {
    as(admin);
    let tx = move(await treasury(), next, {}, 'UseAdmin')
      .withdraw(reward(d.scripts.admin), 0n, toCborHex(VOID))
      .validFrom(emulator.now() - 60_000)
      .validTo(emulator.now() + 180_000);
    for (const s of signers) tx = tx.addSignerKey(key(s));
    return tx;
  };

  it('one key alone can pause but not change the fee', async () => {
    await expect((await adminTx({ ...state, feeBps: 500n }, [admin])).complete()).rejects.toThrow(REFUSED);
    const next = { ...state, pausedUntil: BigInt(emulator.now() + 48 * HOUR) };
    await send(await adminTx(next, [approver]), [admin, approver]);
    state = next;
  }, 60_000);

  it('redeems in kind while paused, without Pyth, and not one unit more', async () => {
    as(user);
    const u = await treasury();
    const vt = state.vtSupply / 10n;
    const q = quoteInKind(state, vt, held(u), u.assets[usdcxUnit]);
    expect(q.units[0]).toBe(8n); // 9.9% of 90 g
    const next = { ...state, vtSupply: state.vtSupply - vt };
    const redeem = (extra: bigint): TxBuilder =>
      vtMint(
        move(u, next, { [goldUnit]: -q.units[0], lovelace: -q.units[1], [usdcxUnit]: -q.usdcx - extra }, 'UseTrade'),
        -vt
      ).withdraw(reward(d.scripts.trade), 0n, toCborHex(encodeTradeAction('RedeemInKind')));
    await expect(redeem(1n).complete()).rejects.toThrow(REFUSED);
    await send(redeem(0n), [user]);
    state = next;
    expect((await treasury()).assets[goldUnit]).toBe(82n);
  }, 60_000);

  it('rotates the admin key only when the new key signs', async () => {
    const next = { ...state, admin: key(user) };
    await expect((await adminTx(next, [admin, approver])).complete()).rejects.toThrow(REFUSED);
    await send(await adminTx(next, [admin, approver, user]), [admin, approver, user]);
    state = next;
  }, 60_000);
});
