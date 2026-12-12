/**
 * Type-level checks, compiled by invoice-new-wallets.test.ts: an invoice
 * wallet is a Standard wallet, so `newWallets.keyMethod` takes only
 * 'standard'. The ledger refuses an Advanced one, and the SDK refuses it at
 * runtime too, for JavaScript callers.
 */
import type {CreateInvoiceNewWallets} from '../../src/index.js';

export const standard: CreateInvoiceNewWallets = {chains: ['niles'], keyMethod: 'standard'};
export const omitted: CreateInvoiceNewWallets = {chains: ['niles']};
// @ts-expect-error - Advanced ('mpc-tss') invoice wallets are refused.
export const advanced: CreateInvoiceNewWallets = {chains: ['niles'], keyMethod: 'mpc-tss'};
