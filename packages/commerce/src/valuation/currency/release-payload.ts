// CTR-MNY-001 MNY-2: the content a release signs, ISO 4217 minor units plus the contracted crypto assets.
// It is deliberately unsigned: the release owner signs currencySnapshotSigningBytes(payload) with a key
// that never enters this repository, and verifyCurrencySnapshot() accepts only that signer.
// Circulating currencies only: fund, precious-metal and testing codes are left out. Compare the list
// with the current ISO 4217 publication before signing, because decimals are immutable once seeded.
import type { CurrencyAsset, CurrencySnapshotPayload } from './snapshot.ts';

const ZERO_DECIMALS = 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF';
const THREE_DECIMALS = 'BHD IQD JOD KWD LYD OMR TND';

const FIAT = [
  'AED:UAE dirham', 'AFN:Afghani', 'ALL:Lek', 'AMD:Armenian dram', 'AOA:Kwanza', 'ARS:Argentine peso', 'AUD:Australian dollar',
  'AWG:Aruban florin', 'AZN:Azerbaijan manat', 'BAM:Convertible mark', 'BBD:Barbados dollar', 'BDT:Taka', 'BHD:Bahraini dinar',
  'BIF:Burundi franc', 'BMD:Bermudian dollar', 'BND:Brunei dollar', 'BOB:Boliviano', 'BRL:Brazilian real', 'BSD:Bahamian dollar',
  'BTN:Ngultrum', 'BWP:Pula', 'BYN:Belarusian ruble', 'BZD:Belize dollar', 'CAD:Canadian dollar', 'CDF:Congolese franc',
  'CHF:Swiss franc', 'CLP:Chilean peso', 'CNY:Yuan renminbi', 'COP:Colombian peso', 'CRC:Costa Rican colon', 'CUP:Cuban peso',
  'CVE:Cabo Verde escudo', 'CZK:Czech koruna', 'DJF:Djibouti franc', 'DKK:Danish krone', 'DOP:Dominican peso', 'DZD:Algerian dinar',
  'EGP:Egyptian pound', 'ERN:Nakfa', 'ETB:Ethiopian birr', 'EUR:Euro', 'FJD:Fiji dollar', 'FKP:Falkland Islands pound',
  'GBP:Pound sterling', 'GEL:Lari', 'GHS:Ghana cedi', 'GIP:Gibraltar pound', 'GMD:Dalasi', 'GNF:Guinean franc', 'GTQ:Quetzal',
  'GYD:Guyana dollar', 'HKD:Hong Kong dollar', 'HNL:Lempira', 'HTG:Gourde', 'HUF:Forint', 'IDR:Rupiah', 'ILS:New Israeli sheqel',
  'INR:Indian rupee', 'IQD:Iraqi dinar', 'IRR:Iranian rial', 'ISK:Iceland krona', 'JMD:Jamaican dollar', 'JOD:Jordanian dinar',
  'JPY:Yen', 'KES:Kenyan shilling', 'KGS:Som', 'KHR:Riel', 'KMF:Comorian franc', 'KPW:North Korean won', 'KRW:Won',
  'KWD:Kuwaiti dinar', 'KYD:Cayman Islands dollar', 'KZT:Tenge', 'LAK:Lao kip', 'LBP:Lebanese pound', 'LKR:Sri Lanka rupee',
  'LRD:Liberian dollar', 'LSL:Loti', 'LYD:Libyan dinar', 'MAD:Moroccan dirham', 'MDL:Moldovan leu', 'MGA:Malagasy ariary',
  'MKD:Denar', 'MMK:Kyat', 'MNT:Tugrik', 'MOP:Pataca', 'MRU:Ouguiya', 'MUR:Mauritius rupee', 'MVR:Rufiyaa',
  'MWK:Malawi kwacha', 'MXN:Mexican peso', 'MYR:Malaysian ringgit', 'MZN:Mozambique metical', 'NAD:Namibia dollar', 'NGN:Naira',
  'NIO:Cordoba oro', 'NOK:Norwegian krone', 'NPR:Nepalese rupee', 'NZD:New Zealand dollar', 'OMR:Rial Omani', 'PAB:Balboa',
  'PEN:Sol', 'PGK:Kina', 'PHP:Philippine peso', 'PKR:Pakistan rupee', 'PLN:Zloty', 'PYG:Guarani', 'QAR:Qatari rial',
  'RON:Romanian leu', 'RSD:Serbian dinar', 'RUB:Russian ruble', 'RWF:Rwanda franc', 'SAR:Saudi riyal',
  'SBD:Solomon Islands dollar', 'SCR:Seychelles rupee', 'SDG:Sudanese pound', 'SEK:Swedish krona', 'SGD:Singapore dollar',
  'SHP:Saint Helena pound', 'SLE:Leone', 'SOS:Somali shilling', 'SRD:Surinam dollar', 'SSP:South Sudanese pound', 'STN:Dobra',
  'SVC:El Salvador colon', 'SYP:Syrian pound', 'SZL:Lilangeni', 'THB:Baht', 'TJS:Somoni', 'TMT:Turkmenistan manat',
  'TND:Tunisian dinar', 'TOP:Pa’anga', 'TRY:Turkish lira', 'TTD:Trinidad and Tobago dollar', 'TWD:New Taiwan dollar',
  'TZS:Tanzanian shilling', 'UAH:Hryvnia', 'UGX:Uganda shilling', 'USD:US dollar', 'UYU:Peso Uruguayo', 'UZS:Uzbekistan sum',
  'VED:Bolivar soberano digital', 'VES:Bolivar soberano', 'VND:Dong', 'VUV:Vatu', 'WST:Tala', 'XAF:CFA franc BEAC',
  'XCD:East Caribbean dollar', 'XCG:Caribbean guilder', 'XOF:CFA franc BCEAO', 'XPF:CFP franc', 'YER:Yemeni rial', 'ZAR:Rand',
  'ZMW:Zambian kwacha', 'ZWG:Zimbabwe gold',
] as const;

const CRYPTO: readonly CurrencyAsset[] = [
  { code: 'BTC', kind: 'crypto', name: 'Bitcoin', decimals: 8, chainId: 'bitcoin-mainnet' },
  { code: 'ETH', kind: 'crypto', name: 'Ether', decimals: 18, chainId: 'ethereum-mainnet' },
  { code: 'USDC', kind: 'crypto', name: 'USD Coin', decimals: 6, chainId: 'ethereum-mainnet', contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
];

/** A fresh copy each call; `version` is the date the release compared the table with ISO 4217. */
export function releaseCurrencySnapshotPayload(version: string): CurrencySnapshotPayload {
  const zero = new Set(ZERO_DECIMALS.split(' '));
  const three = new Set(THREE_DECIMALS.split(' '));
  const fiat = FIAT.map((entry): CurrencyAsset => {
    const [code = '', name = ''] = entry.split(':');
    return { code, kind: 'fiat', name, decimals: zero.has(code) ? 0 : three.has(code) ? 3 : 2 };
  });
  return {
    schema: 'classrup.commerce.currency_snapshot/v1',
    version,
    sourceUrl: 'https://www.iso.org/iso-4217-currency-codes.html',
    assets: [...fiat, ...CRYPTO.map((asset) => ({ ...asset }))],
  };
}
