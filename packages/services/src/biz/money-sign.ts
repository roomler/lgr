/**
 * Which way a document's money goes, for anything that ADDS documents up (#447). The rule lives in `config/money-sign`
 * since #1340, where the web app and the prints read it too: a credit note is shown with the minus it is summed with.
 */
export { NEGATIVE_MONEY_TYPES, moneySign, shownAmount, signedAmount } from 'config/money-sign'
