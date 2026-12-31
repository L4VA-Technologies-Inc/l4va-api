/**
 * The five basket vault scripts of a seed, computed from our own compiled code. Used by the deploy
 * script and, at registration, to prove that a vault really runs this code.
 *
 * basket-blueprint.json is a copy of the compiled code in vault-contract/pilot/plutus.json (that
 * repo is not part of the API image). The deploy script refuses to run when the two differ.
 */
import {
  applyDoubleCborEncoding,
  applySingleCborEncoding,
  fromHex,
  mintingPolicyToId,
  toHex,
  validatorToAddress,
  type Script,
} from '@lucid-evolution/lucid';
import { apply_params_to_script } from '@lucid-evolution/uplc';

import { PD, toCborHex } from '../vault/liquid-vault.codec';

import * as blueprint from './basket-blueprint.json';
import { BASKET_SCRIPTS } from './basket-templates';

export type BasketScriptName = keyof typeof BASKET_SCRIPTS;

export interface BasketSeed {
  txHash: string;
  outputIndex: number;
}

export interface BasketDeployment {
  scripts: Record<BasketScriptName, Script>;
  hashes: Record<BasketScriptName, string>;
  treasuryAddress: string;
}

export type BasketCode = Record<string, string>;

function applyParam(code: BasketCode, name: BasketScriptName, param: PD): Script {
  const compiled = code[BASKET_SCRIPTS[name]];
  if (!compiled) throw new Error(`${BASKET_SCRIPTS[name]} not in the basket blueprint`);
  const applied = apply_params_to_script(
    fromHex(toCborHex({ list: [param] })),
    fromHex(applySingleCborEncoding(compiled))
  );
  return { type: 'PlutusV3', script: applyDoubleCborEncoding(toHex(applied)) };
}

/** mint(seed); treasury / trade / rebalance / admin (mint policy id). */
export function basketDeployment(
  seed: BasketSeed,
  network: 'mainnet' | 'preprod',
  code: BasketCode = blueprint as unknown as BasketCode
): BasketDeployment {
  const mint = applyParam(code, 'mint', {
    constructor: 0,
    fields: [{ bytes: seed.txHash }, { int: BigInt(seed.outputIndex) }],
  });
  const policy = mintingPolicyToId(mint);
  const of = (name: BasketScriptName): Script => applyParam(code, name, { bytes: policy });
  const scripts = {
    mint,
    treasury: of('treasury'),
    trade: of('trade'),
    rebalance: of('rebalance'),
    admin: of('admin'),
  };
  return {
    scripts,
    hashes: {
      mint: policy,
      treasury: mintingPolicyToId(scripts.treasury),
      trade: mintingPolicyToId(scripts.trade),
      rebalance: mintingPolicyToId(scripts.rebalance),
      admin: mintingPolicyToId(scripts.admin),
    },
    treasuryAddress: validatorToAddress(network === 'mainnet' ? 'Mainnet' : 'Preprod', scripts.treasury),
  };
}
