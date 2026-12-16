import { createAppRoutes, type AppRoutesOptions } from "./app-routes.js";

export * from "./app-routes.js";

const DEFAULT_BASE_URL = "https://pay-api.technas.fr";
const SIGNATURE_HEADER = "x-technas-payment-signature";
const DEFAULT_TOLERANCE_S = 300;

/**
 * `failed` n'est PAS définitif : le payeur peut réessayer sur la même page tant que le lien vit
 * (une heure), et le paiement passer ensuite en `completed`.
 * `expired` est définitif : le lien est fermé, aucune transaction n'a réussi. Seulement alors,
 * relancez le client avec une NOUVELLE référence (`canRetry`).
 */
export type PaymentStatus = "creating" | "pending" | "completed" | "failed" | "amount_mismatch" | "expired";

/** Statuts qui ne changeront plus. `failed` n'en fait pas partie. */
const FINAL_STATUSES: readonly PaymentStatus[] = ["completed", "amount_mismatch", "expired"];

/** `true` si le statut ne changera plus : `completed`, `expired` ou `amount_mismatch`. Jamais pour `failed`. */
export function isFinal(payment: { status: PaymentStatus | string }): boolean {
  return (FINAL_STATUSES as readonly string[]).includes(payment.status);
}

/**
 * `true` seulement pour `expired` : le lien est fermé et rien n'a été payé, vous pouvez relancer
 * votre client avec une NOUVELLE référence. Jamais sur `failed` (le client peut encore payer).
 */
export function canRetry(payment: { status: PaymentStatus | string }): boolean {
  return payment.status === "expired";
}

/**
 * Une référence = un essai : `${orderId}-${attempt}`. Gardez `attempt` en base (1, 2, 3…) et
 * passez à `attempt + 1` après `payment.expired`, ou quand le client change d'offre (autre montant).
 */
export function retryReference(orderId: string | number, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new TechnasPayError("invalid_request", "attempt est un entier >= 1", 0);
  }
  return `${orderId}-${attempt}`;
}

/**
 * Comment le client paie. Jamais le nom d'un fournisseur : Technas choisit qui fait passer le paiement.
 * - `mobile_money` (défaut) : Flooz, T-Money, MTN, Orange… L'argent arrive sur votre solde Technas,
 *   reversé ensuite sur votre numéro.
 * - `card` : carte bancaire (et Apple Pay / Google Pay selon l'appareil). Exige un COMPTE CARTE actif :
 *   `startCardOnboarding` une fois, puis `getCardAccount().canAcceptPayments === true`. L'argent arrive
 *   directement sur ce compte (Technas ne le détient pas) : votre solde Technas ne bouge pas.
 */
export type PaymentMethod = "mobile_money" | "card";

/** Tous les moyens de paiement, à énumérer (`for (const m of PAYMENT_METHODS)`). */
export const PAYMENT_METHODS = ["mobile_money", "card"] as const satisfies readonly PaymentMethod[];

/**
 * Tous les réseaux mobile money : le porte-monnaie que le client a dans sa poche, jamais
 * l'intermédiaire qui fait passer le paiement. `mixx` = Mixx by Yas (ex-T-Money, Togocel),
 * `moov` = Moov Money (Flooz au Togo). Ceux réellement ouverts, par pays :
 * `pay.getPaymentMethods(country)`.
 */
export const NETWORKS = [
  "mixx", "moov", "mtn_momo", "orange_money", "wave", "airtel_money", "free_money", "celtiis_cash",
  "djamo", "expresso", "wizall", "mobicash", "mpesa", "telecel_cash", "airteltigo_money", "afrimoney",
  "qmoney", "tnm_mpamba", "emola", "zamtel_kwacha", "ezypesa", "halopesa", "tpesa",
] as const;

/** Un réseau mobile money (voir `NETWORKS`). */
export type Network = (typeof NETWORKS)[number];

/** Les moyens et réseaux ouverts pour votre compte, ce que vous avez activé, et votre ordre. */
export interface PaymentMethods {
  methods: { method: PaymentMethod; enabled: boolean }[];
  /** Réseaux ouverts, par pays, dans VOTRE ordre d'affichage ; `enabled` : votre réglage. */
  networks: { network: Network; name: string; country: string; currency: string | null; enabled: boolean }[];
  networkOrder: Network[];
  /**
   * TOUS les moyens, dans l'ordre du pays demandé (mobile money d'abord là où c'est l'usage, carte
   * ailleurs, ou votre réglage). `null` tant que Technas n'a pas ouvert l'ordre par pays.
   */
  methodOrder: PaymentMethod[] | null;
  /** Votre réglage d'ordre : `{ default?: […], TG?: […] }`. `null` si fermé. */
  methodOrderSettings: Record<string, PaymentMethod[]> | null;
}

export interface AskForPaymentInput {
  /**
   * Montant en unité principale, jamais ×100 : 5000 = 5 000 FCFA, 12.5 = 12,50 €.
   * Entier pour le mobile money ; décimales seulement par carte, dans une devise qui en a (EUR, USD…).
   */
  amount: number;
  /** `mobile_money` par défaut. `card` exige `currency` et un compte carte actif. */
  method?: PaymentMethod;
  /**
   * Facultative. Sans elle : la devise du pays du client (`customer.country`, zone franc CFA),
   * sinon `defaultCurrency`, sinon le payeur choisit son pays sur la page de paiement
   * (XOF ou XAF, même montant : les deux francs CFA sont à parité fixe).
   */
  currency?: string;
  /**
   * UNE RÉFÉRENCE = UN ESSAI. La même référence ne crée jamais deux paiements : la rejouer rend le
   * même essai (utile après une coupure réseau). Pour un nouvel essai après `payment.expired`,
   * générez une NOUVELLE référence (ex. `CMD-42-2`) : rejouer celle d'un paiement expiré lève
   * `TechnasPayError` `payment_expired` (409). Le client change d'offre : nouvel essai aussi ;
   * la référence d'un autre montant lève `reference_conflict` (409).
   */
  reference: string;
  /**
   * `country` : code ISO à deux lettres ("TG", "CM"…). Sans `currency`, il fixe la devise
   * (zone franc CFA seulement) ; hors de cette zone, passez `currency`.
   * `phone` au format international aide la page de paiement à proposer le bon pays.
   */
  customer: { email: string; name: string; phone?: string; country?: string };
  /** Page de retour après un paiement réussi. Elle ne prouve pas le paiement : seul le webhook le prouve. */
  returnUrl: string;
  description?: string;
  /** Rendues telles quelles dans le webhook. 4 Ko maximum. */
  metadata?: Record<string, unknown>;
  /** Pour CE paiement : seuls ces pays (codes ISO), en plus des règles de votre compte. */
  allowedCountries?: string[];
  /** Pour CE paiement : ces pays sont refusés. */
  excludedCountries?: string[];
  /**
   * Avec `currency` : le client choisit quand même son pays, parmi ceux de cette devise
   * (ex. `currency: "XAF", askCountry: true` → Cameroun, Congo, Gabon…).
   */
  askCountry?: boolean;
  /**
   * Qui paie les frais (mobile money en franc CFA) :
   * - `"customer"` : le client paie tout, frais du réseau de paiement ET commission Technas ;
   *   vous recevez EXACTEMENT `amount` ;
   * - `"partner"` : le client paie `amount`, frais compris ; vous recevez le reste.
   * Absent : le réglage de votre compte. Pour connaître les montants avant de créer le
   * paiement : `pay.quote(...)`. Par carte, seulement `"partner"` (`fees_customer_unavailable`).
   */
  fees?: FeesPaidBy;
  /**
   * Les réseaux mobile money permis pour CE paiement (parmi ceux de votre compte). Absent :
   * tous ceux que vous avez activés.
   */
  networks?: Network[];
}

/** Qui paie les frais : le client (`"customer"`) ou vous (`"partner"`). */
export type FeesPaidBy = "partner" | "customer";

/** Ce qu'on demande à `pay.quote` : un montant, et où le client paie. */
export interface QuoteInput {
  /** Votre prix, en unité principale (5000 = 5 000 F CFA). */
  amount: number;
  /** `"mobile_money"` (défaut) ou `"card"`. */
  method?: PaymentMethod;
  /** Pays du client (ISO, ex. `"TG"`). Sans lui : tous les pays de la devise. */
  country?: string;
  /** Un réseau précis, sinon tous ceux du pays. */
  network?: Network;
  /** Sans `country` : `"XOF"` ou `"XAF"`. Obligatoire par carte. */
  currency?: string;
  /** Qui paie les frais ; absent : le réglage de votre compte. */
  fees?: FeesPaidBy;
}

/** Ce qu'on demande à `pay.displayPrice` : ce que vous voulez recevoir, et où. */
export interface DisplayPriceInput {
  /** Ce que vous voulez recevoir au moins, en unité principale (1000 = 1 000 F CFA). */
  receive: number;
  /** Un pays (ISO, ex. `"TG"`). */
  country?: string;
  /** Plusieurs pays : un prix par pays (`byCountry`) et un prix valable partout (`everywhere`). */
  countries?: string[];
  /** Sans pays : `"XOF"` (défaut) ou `"XAF"`. */
  currency?: string;
  /** Le prix est un multiple de ce pas (défaut 50). */
  roundTo?: number;
}

/** Ce que vous recevez, réseau par réseau, au prix affiché. */
export interface DisplayPriceNetwork {
  country: string | null;
  network: Network;
  networkName: string;
  /** Ce que le client paie : jamais plus que le prix affiché. */
  customerTotal: number;
  processingFee: number;
  commission: number;
  /** Ce que vous recevez (au moins `receive`). */
  netAmount: number;
  /** Frais propres de l'opérateur du client, hors Technas : « environ », `null` = inconnus. */
  operatorFeeEstimate: number | null;
}

/** Un prix affiché, avec le réseau qui vous laisse le moins. */
export interface DisplayPriceForCountry {
  price: number;
  currency: string;
  worstNetwork: DisplayPriceNetwork;
  netByNetwork: DisplayPriceNetwork[];
}

/**
 * Le prix rond à afficher pour recevoir au moins `receive`, quel que soit le réseau du client.
 * Créez ensuite le paiement avec `amount: price` et `fees: "partner"` : le client paie
 * exactement ce prix, et le surplus vous reste.
 */
export interface DisplayPrice extends DisplayPriceForCountry {
  /** Toujours `"partner"` : un prix affiché fixe se paie en « vous payez les frais ». */
  feesPaidBy: "partner";
  receive: number;
  roundTo: number;
  countries: string[];
  /** Un prix par pays (avec `country` ou `countries`). */
  byCountry: Record<string, DisplayPriceForCountry>;
  /** Un seul prix valable dans tous ces pays ; `null` si XOF et XAF sont mélangés. */
  everywhere: DisplayPriceForCountry | null;
}

/** Un palier de la grille du réseau de paiement. */
export interface FeeTier {
  minAmount: number;
  maxAmount: number | null;
  percent: number;
  fixed: number;
}

/** Un exemple à 1 000 dans un mode de frais. */
export interface RateExample {
  customerTotal: number;
  processingFee: number;
  commission: number;
  netAmount: number;
}

/** Un réseau de la grille des frais. */
export interface RateNetwork {
  network: Network;
  networkName: string;
  /** Pourcentage du réseau de paiement (palier de 1 000). */
  percent: number;
  fixed: number;
  feeTiers: FeeTier[];
  /** Le plus petit montant que le réseau accepte. */
  minimumAmount: number | null;
  /** Frais propres de l'opérateur du client sur 1 000, hors Technas : « environ », `null` = inconnus. */
  operatorFeeEstimate: number | null;
  /** Exemple à 1 000, dans chaque mode (`null` : pas payable). */
  example1000: { customer: RateExample | null; partner: RateExample | null };
}

/** Un pays de la grille des frais. */
export interface RateCountry {
  country: string;
  currency: string;
  /** La commission Technas. */
  commission: { percent: number; fixed: number };
  networks: RateNetwork[];
}

/** La grille des frais, par pays ouvert et par réseau. */
export interface Rates {
  /** Le mode de votre compte. */
  feesPaidBy: FeesPaidBy;
  countries: RateCountry[];
}

/** Un réseau du devis : ce que le client paie s'il paie avec lui. */
export interface QuoteNetwork {
  /** Le réseau (voir `NETWORKS`), ex. `"mixx"`. */
  network: Network;
  /** Le nom que le client connaît (ex. « Mixx by Yas »). */
  networkName: string;
  /** Ce que le client paie, frais du réseau de paiement compris : le montant à afficher. */
  customerTotal: number;
  /** Les frais du réseau de paiement dans `customerTotal`. */
  processingFee: number;
  /** La commission Technas. */
  commission: number;
  /** Ce que vous recevez. */
  netAmount: number;
  /**
   * Les frais propres de l'opérateur du client, prélevés sur son téléphone EN PLUS, hors
   * Technas : une estimation (« environ »), jamais promise. `null` = inconnus.
   */
  operatorFeeEstimate: number | null;
  /** Le client doit obtenir un code sur son téléphone avant de payer (`otpInstructions`). */
  otpRequired: boolean;
  otpInstructions: string | null;
}

/** Le devis d'un paiement : rien n'est créé. */
export interface Quote {
  method: PaymentMethod;
  currency: string;
  country: string | null;
  feesPaidBy: FeesPaidBy;
  /** Votre prix. */
  amount: number;
  /** Ce que Technas demande au réseau de paiement (avant ses frais). */
  customerAmount: number;
  /**
   * Ce que le client paie, frais du réseau compris (le plus haut des réseaux possibles).
   * Par carte : `amount` (les frais de la carte sont pris sur votre compte carte).
   */
  customerTotal: number;
  /** Les frais du réseau de paiement (le plus haut des réseaux) ; `null` par carte. */
  processingFee: number | null;
  commission: number;
  /** Ce que vous recevez ; `null` par carte (dépend de la carte du client). */
  netAmount: number | null;
  /** Réseau par réseau (mobile money). */
  networks: QuoteNetwork[];
}

/** Hors zone franc CFA : le change appliqué à un paiement. */
export interface PaymentFx {
  /** `local` ou `converted` : dans les deux cas, payé et crédité d'abord dans la devise du client. */
  mode: "local" | "converted";
  /** Unités de la devise payée pour 1 F CFA, avant marge. */
  rate: number;
  /** Le même cours, lisible : 1 unité de la devise payée = `francPerUnit` F CFA. */
  francPerUnit: number;
  /** Votre supplément de change, payé par le client et qui vous revient, en %. */
  marginPct: number;
  /** D'où vient le cours ("Bank of Ghana"…). */
  source: string | null;
  /** La devise dans laquelle votre solde est crédité. */
  creditedCurrency: string;
}

export interface Payment {
  id: string;
  reference: string;
  amount: number;
  /** `null` tant que le payeur n'a pas choisi son pays sur la page de paiement. */
  currency: string | null;
  /** Déjà remboursé : par Technas (`refund`) ou enregistré (`recordExternalRefund`). */
  refundedAmount: number;
  /** Hors zone CFA : le montant que vous avez demandé, en F CFA. `null` sinon. */
  originalAmount: number | null;
  originalCurrency: string | null;
  /** Hors zone CFA : le change appliqué. `null` sinon. */
  fx: PaymentFx | null;
  /** Part de Technas. */
  commission: number;
  /** Ce qui vous revient. */
  netAmount: number;
  /** Ce que le client paie, avant les frais du réseau mobile money (= `amount` sauf frais au client). */
  customerAmount: number;
  /** Qui a payé les frais : `"partner"` ou `"customer"`. */
  feesPaidBy: FeesPaidBy;
  /**
   * Ce que le client paie, frais du réseau de paiement compris (le plus haut des réseaux
   * tant qu'il n'a pas choisi le sien). `null` : inconnu (carte, hors franc CFA, serveur ancien).
   */
  customerTotal: number | null;
  /** Les frais du réseau de paiement dans `customerTotal`. */
  processingFee: number | null;
  /** Le réseau avec lequel le client a payé, une fois payé (`null` avant, ou par carte). */
  network: Network | null;
  /** Les réseaux permis pour ce paiement, s'il les a restreints. */
  networks: Network[] | null;
  status: PaymentStatus;
  /** `mobile_money` ou `card`. */
  method: PaymentMethod;
  checkoutUrl: string | null;
  metadata: Record<string, unknown>;
  testMode: boolean;
  createdAt: string;
  completedAt: string | null;
  /** Après cet instant, plus personne ne peut payer ce lien (une heure ; repoussée si la page du fournisseur s'ouvre tard). */
  expiresAt: string | null;
  /** Posé avec le statut `expired`. */
  expiredAt: string | null;
  /** Annulé par vous (`cancelPayment`) : quand. `null` sinon. */
  canceledAt: string | null;
  /** `canceled_by_partner` quand vous l'avez annulé. `null` sinon. */
  cancelReason: string | null;
  /** Avis `payment.expired` : `canceled` (annulé) ou `timeout` (lien expiré). `null` si absent (avis ancien). */
  reason: string | null;
}

/**
 * Ce que VOTRE backend renvoie à votre app (`{ payment: toAppJson(p) }`) : ni commission, ni
 * montant net, ni métadonnées. C'est le contrat que lit `technas_pay_flutter`.
 */
export function toAppJson(payment: Payment) {
  return {
    id: payment.id,
    reference: payment.reference,
    status: payment.status,
    checkout_url: payment.checkoutUrl,
    amount: payment.amount,
    currency: payment.currency,
    expires_at: payment.expiresAt,
    method: payment.method ?? "mobile_money",
  };
}

export interface Balance {
  currency: string;
  amount: number;
}

export interface Settlement {
  id: string;
  /** Ce qui a quitté votre solde. */
  amount: number;
  /** Frais du versement mobile money, à votre charge : vous recevez `amount - fee`. */
  fee: number;
  currency: string;
  status: "pending" | "completed" | "failed";
  createdAt: string;
}

export interface PaymentEvent {
  /** Stable d'un essai à l'autre : servez-vous-en pour ignorer un doublon. */
  id: string;
  /** `payment.failed` n'est pas définitif ; `payment.expired` l'est (relancez avec une nouvelle référence). */
  type: "payment.completed" | "payment.failed" | "payment.expired";
  createdAt: string;
  payment: {
    id: string;
    reference: string;
    status: PaymentStatus;
    amount: number;
    currency: string;
    commission: number;
    netAmount: number;
    /** Ce que le client paie, avant les frais du réseau (= `amount` sauf frais au client). */
    customerAmount: number;
    feesPaidBy: FeesPaidBy;
    /** Ce que le client a payé, frais du réseau compris (`null` : inconnu). */
    customerTotal: number | null;
    processingFee: number | null;
    /** Le réseau avec lequel le client a payé. */
    network: Network | null;
    metadata: Record<string, unknown>;
    completedAt: string | null;
    /** Hors zone CFA : le montant demandé en F CFA ; `amount` et `currency` sont ce qui a été payé. */
    originalAmount: number | null;
    originalCurrency: string | null;
    fx: PaymentFx | null;
    expiresAt: string | null;
    expiredAt: string | null;
    /** `payment.expired` : `canceled` (vous l'avez annulé, `cancelPayment`) ou `timeout`. `null` dans un avis ancien. */
    reason: string | null;
    /** `payment.expired` après une annulation : quand. `null` sinon. */
    canceledAt: string | null;
    cancelReason: string | null;
  };
}

/** Le numéro mobile money où Technas vous reverse votre solde. */
export interface PayoutDestination {
  /** Code pays ISO à deux lettres : "TG", "BJ", "CM"… */
  country: string;
  /** Code réseau de `getPayoutNetworks(country)` : "moov_tg", "togocel"… */
  network: string;
  /** Format international : "+22890000000". */
  phone: string;
  /** Nom du titulaire du compte mobile money. */
  beneficiaryName: string;
}

export interface PayoutDestinationView extends PayoutDestination {
  currency: string;
  /**
   * `awaiting_confirmation` : le responsable du compte a reçu un e-mail, rien ne change avant son clic.
   * `scheduled` : confirmé, actif à `effectiveAt` (48 h après la confirmation d'un changement).
   * `active` : reçoit les reversements de cette devise.
   */
  status: "awaiting_confirmation" | "scheduled" | "active";
  effectiveAt: string | null;
  confirmExpiresAt: string | null;
}

/** Un numéro par devise : on ne verse pas des XAF sur un numéro du Togo. */
export interface PayoutDestinationState {
  destinations: {
    currency: string;
    /** `null` : aucun reversement ne peut partir dans cette devise ; l'argent attend sur le solde. */
    current: PayoutDestinationView | null;
    pending: PayoutDestinationView | null;
  }[];
}

export interface PayoutNetwork {
  code: string;
  name: string;
  /** La devise versée sur ce réseau. */
  currency: string | null;
}

export interface PayoutDestinationEvent {
  id: string;
  /**
   * `payout_destination.change_scheduled` : un nouveau numéro a été demandé, actif dans 48 h.
   * Si ce n'est pas vous, prévenez Technas tout de suite.
   * `payout_destination.updated` : ce numéro reçoit désormais vos reversements.
   */
  type: "payout_destination.change_scheduled" | "payout_destination.updated";
  createdAt: string;
  destination: PayoutDestinationView;
}

/** Comment un remboursement est rendu : mobile money (`payout`), hors plateforme (`external`) ou sur la carte (`card`). */
export type RefundKind = "payout" | "external" | "card";

/** Qui paie les frais mobile money du renvoi d'un remboursement. */
export type RefundFees = "partner" | "customer";

export interface Refund {
  /**
   * `payout` : renvoyé par Technas sur le numéro mobile money qui a payé (débité de votre solde).
   * `card` : paiement par carte, remboursé sur la carte depuis VOTRE compte carte (solde Technas intact).
   *   Un ancien `"stripe"` renvoyé par l'API est lu comme `"card"`.
   * `external` : fait hors plateforme, seulement enregistré.
   */
  id: string;
  paymentId: string;
  /** La `reference` de la commande remboursée. */
  paymentReference: string;
  /** Ce qui est décompté du paiement : jamais plus que le montant payé, au total. */
  amount: number;
  /** Ce qui arrive sur le téléphone du client : `amount`, moins `fee` si `fees` vaut `"customer"`. */
  sentAmount: number;
  /** Frais mobile money du renvoi. */
  fee: number;
  fees: RefundFees;
  /** Ce qui a quitté votre solde : `amount + fee` (`"partner"`) ou `amount` (`"customer"`). */
  balanceDebit: number;
  currency: string;
  /** `pending` : en route, le résultat arrive par webhook (`refund.completed` ou `refund.failed`). */
  status: "pending" | "completed" | "failed";
  /** Raison d'un échec. Le solde est alors recrédité de `balanceDebit`. */
  failure: string | null;
  /** `payout` : renvoyé par Technas. `external` : fait hors plateforme, seulement enregistré. `card` : remboursé sur la carte. */
  kind: RefundKind;
  /** Remboursement enregistré : le moyen utilisé ("Flooz", "Espèces"…), la note, qui l'a fait. */
  method: string | null;
  note: string | null;
  recordedBy: string | null;
  createdAt: string;
}

export interface RefundEvent {
  id: string;
  /** `refund.recorded` : un remboursement fait hors plateforme vient d'être enregistré. */
  type: "refund.completed" | "refund.failed" | "refund.recorded";
  createdAt: string;
  refund: Refund;
}

export interface TopUp {
  id: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  /** Ouvrez cette page pour payer la recharge par mobile money. */
  checkoutUrl: string;
  testMode: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface TopUpEvent {
  id: string;
  type: "balance.topped_up";
  createdAt: string;
  topUp: { id: string; amount: number; currency: string; completedAt: string | null };
}

/** Un reversement de votre solde vers votre numéro mobile money. */
export interface SettlementInfo {
  id: string;
  /** Ce qui a quitté votre solde. */
  amount: number;
  /** Frais du versement mobile money, à votre charge. */
  fee: number;
  /** Ce qui arrive sur votre numéro (`amount` moins `fee`). */
  netAmount: number;
  currency: string;
  status: "completed" | "failed" | (string & {});
  createdAt: string | null;
}

export interface SettlementEvent {
  id: string;
  /**
   * `settlement.completed` : l'argent est arrivé sur votre numéro.
   * `settlement.failed` : le versement a échoué, `amount` est revenu sur votre solde.
   */
  type: "settlement.completed" | "settlement.failed";
  createdAt: string;
  settlement: SettlementInfo;
}

/**
 * Où en est votre compte de paiement par carte.
 * - `not_started` : jamais ouvert, appelez `startCardOnboarding`.
 * - `onboarding` : inscription commencée, pas finie (identité, banque…) : renvoyez le responsable sur un lien neuf.
 * - `under_review` : tout est donné, le prestataire carte vérifie (quelques minutes à quelques jours).
 * - `restricted` : il manque quelque chose (`requirements`) ou le compte est suspendu (`disabledReason`).
 * - `enabled` : les paiements par carte sont ouverts.
 */
export type CardAccountStatus = "not_started" | "onboarding" | "under_review" | "restricted" | "enabled";

export interface CardAccount {
  status: CardAccountStatus;
  /** Seule condition pour `askForPayment({ method: "card" })`. */
  canAcceptPayments: boolean;
  /** L'argent encaissé part vers votre banque (calendrier réglé dans votre tableau de bord carte). */
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  /** Pays du compte (le vôtre, pas celui de vos clients). */
  country: string | null;
  /** Ce qui manque encore, en codes du prestataire carte (`external_account`, `individual.verification.document`…). */
  requirements: string[];
  disabledReason: string | null;
  testMode: boolean;
  updatedAt: string | null;
}

export interface CardOnboardingLink {
  /** À ouvrir par le RESPONSABLE du compte (pas le développeur) : il y donne son identité et sa banque. */
  url: string;
  /** `onboarding` : inscription à faire ou finir. `dashboard` : déjà fini, son tableau de bord (virements, banque). */
  kind: "onboarding" | "dashboard";
  /** Le lien d'inscription expire vite (minutes) : ne l'envoyez pas par e-mail, générez-le au clic. */
  expiresAt: string | null;
  account: CardAccount;
}

export interface CardAccountEvent {
  id: string;
  type: "card_account.updated";
  createdAt: string;
  account: CardAccount;
}

/**
 * Seuil d'identité du compte (`getAccountKyc()`). En réel, un compte sans pièce d'identité
 * vérifiée voit ses NOUVEAUX paiements mobile money refusés (`kyc_required`) au-delà de
 * `thresholdXof` F CFA encaissés en cumul, ou `graceDays` jours après son premier paiement réel
 * encaissé. Rien de ce qui existe n'est bloqué ; la carte n'est pas concernée. Ces chiffres
 * viennent de l'API : ne les écrivez jamais en dur.
 *
 * - `ok` : rien à faire pour l'instant.
 * - `soon` : seuil proche (montant ou échéance) : le responsable dépose sa pièce dans la console.
 * - `blocked` : nouveaux paiements mobile money refusés jusqu'à la vérification.
 * - `verified` : pièce vérifiée, plus de seuil.
 * - `not_applicable` : le seuil ne s'applique pas à ce compte (`applies` faux).
 *
 * Une valeur inconnue de cette version du paquet est rendue telle quelle.
 */
export type KycStage = "ok" | "soon" | "blocked" | "verified" | "not_applicable" | (string & {});
/** Niveau de vérification obtenu : `none`, `identity` (pièce d'identité), `business` (entreprise). */
export type KycLevel = "none" | "identity" | "business" | (string & {});
/** Ce qui bloque, ou bloquera : `amount` (cumul encaissé) ou `duration` (délai depuis le premier paiement). */
export type KycReason = "amount" | "duration" | (string & {});

export interface AccountKyc {
  /** Faux : le seuil ne s'applique pas à ce compte (`stage === "not_applicable"`). */
  applies: boolean;
  stage: KycStage;
  level: KycLevel;
  /** Jours écoulés depuis le premier paiement réel encaissé, `null` avant. */
  daysElapsed: number | null;
  /** Cumul à partir duquel `stage` passe à `soon`. */
  warnFromXof: number;
  /** Date à partir de laquelle `stage` passe à `soon`, `null` avant le premier paiement. */
  warnFromDate: string | null;
  /** Cumul encaissé en réel, en F CFA. */
  collectedXof: number;
  /** Seuil de cumul, en F CFA. Lu ici, jamais écrit en dur. */
  thresholdXof: number;
  /** Délai, en jours, après le premier paiement réel encaissé. Lu ici, jamais écrit en dur. */
  graceDays: number;
  firstCollectedAt: string | null;
  /** Échéance du délai, `null` avant le premier paiement. */
  deadline: string | null;
  /** Délai accordé par Technas jusqu'à cette date, sinon `null`. */
  waiverUntil: string | null;
  blocked: boolean;
  reason: KycReason | null;
  /** Où le RESPONSABLE du compte dépose sa pièce. */
  consoleUrl: string;
}

/**
 * Avis `account.kyc_required` : envoyé à 80 % du seuil (`amount_80`), 7 jours avant l'échéance
 * (`deadline_7d`), puis au premier refus (`blocked`). Prévenez le RESPONSABLE du compte, pas le client.
 */
export interface KycRequiredEvent {
  id: string;
  type: "account.kyc_required";
  createdAt: string;
  kyc: {
    reason: "amount_80" | "deadline_7d" | "blocked" | (string & {});
    collectedXof: number;
    thresholdXof: number;
    deadline: string | null;
    blocked: boolean;
    consoleUrl: string;
    /**
     * Les champs suivants reprennent `getAccountKyc()` au moment de l'avis. Facultatifs :
     * `null` sur un avis plus ancien qui ne les porte pas.
     */
    stage: KycStage | null;
    /** Ce qui bloque, ou bloquera : `amount` ou `duration`, sinon `null`. */
    blockReason: KycReason | null;
    /** Jours écoulés depuis le premier paiement réel encaissé. */
    daysElapsed: number | null;
    /** Délai, en jours, après le premier paiement réel encaissé. */
    graceDays: number | null;
    firstCollectedAt: string | null;
  };
}

/** Un type d'événement que cette version du package ne connaît pas encore. */
export interface OtherEvent {
  id: string;
  type: string;
  createdAt: string;
  data: Record<string, unknown>;
}

export type TechnasPayEvent =
  | PaymentEvent
  | PayoutDestinationEvent
  | RefundEvent
  | TopUpEvent
  | SettlementEvent
  | BalanceConvertedEvent
  | FxModeEvent
  | CardAccountEvent
  | KycRequiredEvent
  | OtherEvent;

export interface WebhookHandlers {
  onCompleted?: (event: PaymentEvent) => void | Promise<void>;
  /**
   * Un refus n'est PAS définitif : le client peut réessayer sur la même page et `onCompleted`
   * arriver ensuite. N'annulez rien, ne relancez rien ici : attendez `onExpired`.
   */
  onFailed?: (event: PaymentEvent) => void | Promise<void>;
  /**
   * Définitif : le lien a expiré et rien n'a été payé (vérifié chez l'opérateur par Technas).
   * C'est le seul moment où relancer votre client, avec une NOUVELLE référence.
   */
  onExpired?: (event: PaymentEvent) => void | Promise<void>;
  /** Changement de numéro de reversement demandé ou devenu actif. */
  onPayoutDestination?: (event: PayoutDestinationEvent) => void | Promise<void>;
  /** Remboursement arrivé (`refund.completed`) ou échoué (`refund.failed`, solde recrédité). Prévenez votre client. */
  onRefund?: (event: RefundEvent) => void | Promise<void>;
  /** Recharge de solde payée. */
  onTopUp?: (event: TopUpEvent) => void | Promise<void>;
  /** Reversement arrivé sur votre numéro (`settlement.completed`) ou échoué (`settlement.failed`, solde recrédité). */
  onSettlement?: (event: SettlementEvent) => void | Promise<void>;
  /** Mode `converted` : une partie de votre solde a été changée en F CFA, au cours et au coût réels. */
  onBalanceConverted?: (event: BalanceConvertedEvent) => void | Promise<void>;
  /** Votre option hors zone CFA a changé. Si ce n'est pas vous, prévenez Technas. */
  onFxModeUpdated?: (event: FxModeEvent) => void | Promise<void>;
  /** Votre compte carte a changé d'état (ouvert, à compléter, suspendu…). */
  onCardAccountUpdated?: (event: CardAccountEvent) => void | Promise<void>;
  /**
   * Seuil d'identité proche ou atteint (`account.kyc_required`) : prévenez le RESPONSABLE du
   * compte qu'il dépose sa pièce sur `event.kyc.consoleUrl`.
   */
  onKycRequired?: (event: KycRequiredEvent) => void | Promise<void>;
}

export interface TechnasPayOptions {
  /** Le secret fourni par Technas, en général `process.env.TECHNAS_PAY_SECRET`. */
  secret: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /**
   * Options ajoutées à chaque requête, par exemple `{ cache: "no-store" }` sous Next.js.
   * Ni `method`, ni `headers`, ni `body` : le SDK les pose lui-même.
   */
  requestInit?: Omit<RequestInit, "method" | "headers" | "body">;
  /** Âge maximal accepté pour un webhook, en secondes. 300 par défaut. */
  webhookToleranceSeconds?: number;
  /**
   * Devise d'un paiement sans `currency` ni pays du client connu : "XOF", "XAF"…
   * Inutile en zone franc CFA : sans elle, le payeur choisit son pays et la devise suit.
   */
  defaultCurrency?: string;
}

/**
 * Zone franc CFA : pays → devise. UEMOA en XOF, CEMAC en XAF, à parité fixe : un montant
 * sans devise vaut la même chose dans les deux. Hors de cette zone, il faudrait convertir :
 * passez `currency` vous-même.
 */
export const CURRENCY_BY_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  // UEMOA
  BJ: "XOF", BF: "XOF", CI: "XOF", GW: "XOF", ML: "XOF", NE: "XOF", SN: "XOF", TG: "XOF",
  // CEMAC
  CM: "XAF", CF: "XAF", CG: "XAF", GA: "XAF", GQ: "XAF", TD: "XAF",
});

/** La devise d'un pays de la zone franc CFA (code ISO à deux lettres), sinon `undefined`. */
export function currencyForCountry(country: string | undefined): string | undefined {
  return country ? CURRENCY_BY_COUNTRY[country.trim().toUpperCase()] : undefined;
}

export class TechnasPayError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** 0 quand le service n'a pas pu être joint, ou que l'erreur est détectée avant tout appel. */
    readonly status: number,
    readonly errors?: { field: string; message: string }[],
    /**
     * `payment_expired` : la référence passée à `askForPayment` est celle d'un essai expiré ; créez
     * un nouveau paiement avec une NOUVELLE référence (ne réessayez pas le même appel).
     * `reference_conflict` : la référence est celle d'un essai d'un autre montant (le client a
     * changé d'offre) ; annulez l'ancien essai (`cancelPayment`), puis nouvel essai,
     * `retryReference(orderId, n + 1)`.
     * `payment_already_completed` (`cancelPayment`) : il est payé ; relisez-le, ne créez rien.
     * `payment_in_progress` : une demande est en cours chez l'opérateur ; réessayable plus tard.
     * Précisions selon le code : `missingAmount` et `currency` pour `insufficient_balance`
     * (rechargez au moins ce montant avec `topUpBalance`), `refundableAmount` pour
     * `refund_exceeds_payment`.
     */
    readonly details: {
      missingAmount?: number;
      currency?: string;
      refundableAmount?: number;
      /** `country_not_available` : ce qui manque (`no_payout_number`…). */
      reason?: string;
      /** `risk_not_accepted` : le texte du risque à accepter. */
      risk?: string;
      /** `card_account_not_ready` : où en est votre compte carte (`not_started`, `onboarding`…). */
      accountStatus?: CardAccountStatus;
      /** `kyc_required` (et `reason` : `amount` | `duration`) : où le responsable dépose sa pièce. */
      consoleUrl?: string;
      /** `contract_required` : la version du contrat à accepter dans la console. */
      version?: string;
      /** `amount_too_low` : le plus petit montant possible (minimum du réseau, frais compris). */
      minimumAmount?: number;
      /** `installment_amount_mismatch` (abonnement dégressif) : le prix de l'échéance à payer. */
      expectedAmount?: number;
    } = {},
  ) {
    super(message);
    this.name = "TechnasPayError";
  }

  /** Vrai si refaire le même appel, avec la même référence, a du sens. */
  get retryable(): boolean {
    return this.code === "network_error" || this.status === 429 || this.status >= 500 || this.code === "payment_in_progress";
  }
}

const PAYMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Un identifiant de paiement dans une adresse : refusé avant tout appel s'il n'en a pas la forme. */
function paymentSegment(id: string): string {
  if (typeof id !== "string" || !PAYMENT_ID.test(id)) {
    throw new TechnasPayError("invalid_request", "Identifiant de paiement invalide", 0);
  }
  return id;
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

interface ParsedSecret {
  apiKey: string;
  webhookSecret: string;
  mode: "live" | "test";
}

function parseSecret(secret: string | undefined): ParsedSecret {
  // Le message ne cite jamais la valeur reçue : il finirait dans des journaux.
  const match = /^tps_(live|test)_([^.\s]+)\.([^.\s]+)$/.exec(secret ?? "");
  if (!match) {
    throw new TechnasPayError(
      "invalid_secret",
      "Secret Technas absent ou mal formé. Vérifiez la variable TECHNAS_PAY_SECRET.",
      0,
    );
  }
  return { mode: match[1] as "live" | "test", apiKey: match[2]!, webhookSecret: match[3]! };
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** `crypto` global (Node 19+, Bun, Deno, edge), sinon `node:crypto` (Node 18). */
async function webCrypto(): Promise<Crypto> {
  if (globalThis.crypto?.subtle) return globalThis.crypto;
  const mod: any = await import("node:crypto" as string);
  return mod.webcrypto as Crypto;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const crypto = await webCrypto();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function parseCardAccount(raw: any): CardAccount {
  return {
    status: raw.status,
    canAcceptPayments: Boolean(raw.can_accept_payments),
    payoutsEnabled: Boolean(raw.payouts_enabled),
    detailsSubmitted: Boolean(raw.details_submitted),
    country: raw.country ?? null,
    requirements: raw.requirements ?? [],
    disabledReason: raw.disabled_reason ?? null,
    testMode: Boolean(raw.test_mode),
    updatedAt: raw.updated_at ?? null,
  };
}

function parseAccountKyc(raw: any): AccountKyc {
  return {
    applies: Boolean(raw.applies),
    stage: raw.stage,
    level: raw.level,
    daysElapsed: raw.days_elapsed ?? null,
    warnFromXof: raw.warn_from_xof,
    warnFromDate: raw.warn_from_date ?? null,
    collectedXof: raw.collected_xof,
    thresholdXof: raw.threshold_xof,
    graceDays: raw.grace_days,
    firstCollectedAt: raw.first_collected_at ?? null,
    deadline: raw.deadline ?? null,
    waiverUntil: raw.waiver_until ?? null,
    blocked: Boolean(raw.blocked),
    reason: raw.reason ?? null,
    consoleUrl: raw.console_url,
  };
}

function parseDisplayPriceNetwork(n: any): DisplayPriceNetwork {
  return {
    country: n.country ?? null,
    network: n.network,
    networkName: n.network_name ?? n.network,
    customerTotal: n.customer_total,
    processingFee: n.processing_fee,
    commission: n.commission,
    netAmount: n.net_amount,
    operatorFeeEstimate: n.operator_fee_estimate ?? null,
  };
}

function parseDisplayPriceForCountry(raw: any, devise?: string): DisplayPriceForCountry {
  return {
    price: raw.price,
    currency: raw.currency ?? devise,
    worstNetwork: parseDisplayPriceNetwork(raw.worst_network),
    netByNetwork: (raw.net_by_network ?? []).map(parseDisplayPriceNetwork),
  };
}

function parseDisplayPrice(raw: any): DisplayPrice {
  const byCountry: Record<string, DisplayPriceForCountry> = {};
  for (const [pays, v] of Object.entries(raw.by_country ?? {})) byCountry[pays] = parseDisplayPriceForCountry(v);
  return {
    ...parseDisplayPriceForCountry(raw),
    feesPaidBy: "partner",
    receive: raw.receive,
    roundTo: raw.round_to,
    countries: raw.countries ?? [],
    byCountry,
    everywhere: raw.everywhere ? parseDisplayPriceForCountry(raw.everywhere) : null,
  };
}

function parseRateExample(e: any): RateExample | null {
  return e
    ? { customerTotal: e.customer_total, processingFee: e.processing_fee, commission: e.commission, netAmount: e.net_amount }
    : null;
}

function parseRates(raw: any): Rates {
  return {
    feesPaidBy: raw.fees_paid_by ?? "partner",
    countries: (raw.countries ?? []).map((c: any) => ({
      country: c.country,
      currency: c.currency,
      commission: { percent: c.commission?.percent ?? 0, fixed: c.commission?.fixed ?? 0 },
      networks: (c.networks ?? []).map((n: any) => ({
        network: n.network,
        networkName: n.network_name ?? n.network,
        percent: n.percent,
        fixed: n.fixed ?? 0,
        feeTiers: (n.fee_tiers ?? []).map((t: any) => ({
          minAmount: t.min_amount, maxAmount: t.max_amount ?? null, percent: t.percent, fixed: t.fixed ?? 0,
        })),
        minimumAmount: n.minimum_amount ?? null,
        operatorFeeEstimate: n.operator_fee_estimate ?? null,
        example1000: {
          customer: parseRateExample(n.example_1000?.customer),
          partner: parseRateExample(n.example_1000?.partner),
        },
      })),
    })),
  };
}

function parseQuote(raw: any): Quote {
  return {
    method: raw.method ?? "mobile_money",
    currency: raw.currency,
    country: raw.country ?? null,
    feesPaidBy: raw.fees_paid_by ?? "partner",
    amount: raw.amount,
    customerAmount: raw.customer_amount ?? raw.amount,
    customerTotal: raw.customer_total ?? raw.amount,
    processingFee: raw.processing_fee ?? null,
    commission: raw.commission,
    netAmount: raw.net_amount ?? null,
    networks: (raw.networks ?? []).map((n: any) => ({
      network: n.network,
      networkName: n.network_name ?? n.network,
      customerTotal: n.customer_total,
      processingFee: n.processing_fee,
      commission: n.commission,
      netAmount: n.net_amount,
      operatorFeeEstimate: n.operator_fee_estimate ?? null,
      otpRequired: Boolean(n.otp_required),
      otpInstructions: n.otp_instructions ?? null,
    })),
  };
}

function parsePayment(raw: any): Payment {
  return {
    id: raw.id,
    reference: raw.reference,
    amount: raw.amount,
    currency: raw.currency,
    commission: raw.commission,
    netAmount: raw.net_amount,
    customerAmount: raw.customer_amount ?? raw.amount,
    feesPaidBy: raw.fees_paid_by ?? "partner",
    customerTotal: raw.customer_total ?? null,
    processingFee: raw.processing_fee ?? null,
    network: raw.network ?? null,
    networks: raw.networks ?? null,
    status: raw.status,
    method: raw.method ?? "mobile_money",
    refundedAmount: raw.refunded_amount ?? 0,
    originalAmount: raw.original_amount ?? null,
    originalCurrency: raw.original_currency ?? null,
    fx: parseFx(raw.fx),
    checkoutUrl: raw.checkout_url ?? null,
    metadata: raw.metadata ?? {},
    testMode: Boolean(raw.test_mode),
    createdAt: raw.created_at,
    completedAt: raw.completed_at ?? null,
    expiresAt: raw.expires_at ?? null,
    expiredAt: raw.expired_at ?? null,
    canceledAt: raw.canceled_at ?? null,
    cancelReason: raw.cancel_reason ?? null,
    reason: raw.reason ?? null,
  };
}

function parseDestination(raw: any): PayoutDestinationView {
  return {
    currency: raw.currency,
    country: raw.country,
    network: raw.network,
    phone: raw.phone,
    beneficiaryName: raw.beneficiary_name,
    status: raw.status,
    effectiveAt: raw.effective_at ?? null,
    confirmExpiresAt: raw.confirm_expires_at ?? null,
  };
}

function parseEvent(raw: any): TechnasPayEvent {
  const d = raw?.data;
  if (!raw?.id || !raw?.type || typeof d !== "object" || d === null) throw new WebhookVerificationError("Webhook illisible");
  if (raw.type === "payout_destination.change_scheduled" || raw.type === "payout_destination.updated") {
    return {
      id: raw.id,
      type: raw.type,
      createdAt: raw.created_at,
      destination: parseDestination(d),
    };
  }
  if (raw.type === "refund.completed" || raw.type === "refund.failed" || raw.type === "refund.recorded") {
    return { id: raw.id, type: raw.type, createdAt: raw.created_at, refund: parseRefund(d) };
  }
  if (raw.type === "balance.converted") {
    return {
      id: raw.id, type: raw.type, createdAt: raw.created_at,
      conversion: {
        id: d.id, fromCurrency: d.from_currency, fromAmount: d.from_amount, toCurrency: d.to_currency,
        grossAmount: d.gross_amount, cost: d.cost, creditedAmount: d.credited_amount, effectiveRate: d.effective_rate,
      },
    };
  }
  if (raw.type === "fx_mode.updated") {
    return {
      id: raw.id, type: raw.type, createdAt: raw.created_at,
      fx: { mode: d.mode, previousMode: d.previous_mode, markupPct: d.markup_pct, homeCurrency: d.home_currency },
    };
  }
  if (raw.type === "card_account.updated") {
    return { id: raw.id, type: raw.type, createdAt: raw.created_at, account: parseCardAccount(d) };
  }
  if (raw.type === "account.kyc_required") {
    return {
      id: raw.id, type: raw.type, createdAt: raw.created_at,
      kyc: {
        reason: d.reason,
        collectedXof: d.collected_xof,
        thresholdXof: d.threshold_xof,
        deadline: d.deadline ?? null,
        blocked: Boolean(d.blocked),
        consoleUrl: d.console_url,
        stage: d.stage ?? null,
        blockReason: d.block_reason ?? null,
        daysElapsed: d.days_elapsed ?? null,
        graceDays: d.grace_days ?? null,
        firstCollectedAt: d.first_collected_at ?? null,
      },
    };
  }
  if (raw.type === "balance.topped_up") {
    return {
      id: raw.id,
      type: raw.type,
      createdAt: raw.created_at,
      topUp: { id: d.id, amount: d.amount, currency: d.currency, completedAt: d.completed_at ?? null },
    };
  }
  if (raw.type === "settlement.completed" || raw.type === "settlement.failed") {
    return {
      id: raw.id,
      type: raw.type,
      createdAt: raw.created_at,
      settlement: {
        id: d.id,
        amount: d.amount,
        fee: d.fee ?? 0,
        netAmount: d.net_amount ?? d.amount - (d.fee ?? 0),
        currency: d.currency,
        status: d.status,
        createdAt: d.created_at ?? null,
      },
    };
  }
  if (raw.type !== "payment.completed" && raw.type !== "payment.failed" && raw.type !== "payment.expired") {
    return { id: raw.id, type: raw.type, createdAt: raw.created_at, data: d };
  }
  if (!d.id) throw new WebhookVerificationError("Webhook illisible");
  return {
    id: raw.id,
    type: raw.type,
    createdAt: raw.created_at,
    payment: {
      id: d.id,
      reference: d.reference,
      status: d.status,
      amount: d.amount,
      currency: d.currency,
      commission: d.commission,
      netAmount: d.net_amount,
      customerAmount: d.customer_amount ?? d.amount,
      feesPaidBy: d.fees_paid_by ?? "partner",
      customerTotal: d.customer_total ?? null,
      processingFee: d.processing_fee ?? null,
      network: d.network ?? null,
      metadata: d.metadata ?? {},
      completedAt: d.completed_at ?? null,
      originalAmount: d.original_amount ?? null,
      originalCurrency: d.original_currency ?? null,
      fx: parseFx(d.fx),
      expiresAt: d.expires_at ?? null,
      expiredAt: d.expired_at ?? null,
      reason: d.reason ?? null,
      canceledAt: d.canceled_at ?? null,
      cancelReason: d.cancel_reason ?? null,
    },
  };
}

function parseFx(raw: any): PaymentFx | null {
  if (!raw) return null;
  return {
    mode: raw.mode,
    rate: raw.rate,
    francPerUnit: raw.franc_per_unit,
    marginPct: raw.margin_pct ?? 0,
    source: raw.source ?? null,
    creditedCurrency: raw.credited_currency,
  };
}

/** Votre option hors zone CFA, ses risques, vos règles de pays, et ce qui est ouvert. */
export interface FxMode {
  /** `none` : seuls les pays de la zone CFA. `local` ou `converted` : voir `risks`. */
  mode: "none" | "local" | "converted";
  /**
   * Les options que vous pouvez choisir aujourd'hui. `converted` n'y est pas tant que Technas
   * n'a aucune filière de change : `setFxMode({ mode: "converted" })` lève alors `fx_mode_unavailable`.
   */
  availableModes: ("none" | "local" | "converted")[];
  /** Devise de votre solde après change, en mode `converted`. */
  homeCurrency: string;
  /** Votre supplément de change, payé par le client et qui vous revient, en %. */
  markupPct: number;
  /** Quand vous avez accepté le risque de votre option (`null` : jamais). */
  riskAcceptedAt: string | null;
  riskVersion: string;
  /**
   * Ce que vous acceptez, dit simplement, pour `none`, `local`, `converted` et `markup`.
   * À lire (ou à faire lire par votre agent) avant `setFxMode`. Technas ne couvre aucun risque.
   */
  risks: Record<"none" | "local" | "converted" | "markup", string>;
  /** Où vous vendez : `allowed` (`null` : tous) et `excluded`. */
  countryRules: { allowed: string[] | null; excluded: string[] };
  countries: {
    country: string;
    name: string;
    currency: string;
    available: boolean;
    /**
     * Ce qui manque quand `available` est faux : `no_operator` (pas d'opérateur ouvert),
     * `no_fresh_rate` (pas de cours frais : 24 h, 72 h s'il a été publié un vendredi ou le
     * week-end ; ou les deux sources de cours diffèrent de plus de 2 %), `no_payout_number` (aucun numéro de
     * reversement confirmé dans la devise nécessaire), `no_fx_channel` (personne pour changer
     * ce solde), `currency_not_enabled`.
     */
    reason: string | null;
    rate: number | null;
    rateSource: string | null;
    ratePublishedAt: string | null;
    markupPct: number;
    /** Mode `converted` : coût estimé du change, en %. Le coût RÉEL vous sera retiré. */
    estimatedConversionCostPct: number | null;
  }[];
}

/** Un change fait pour vous en mode `converted`, au cours et au coût réels. */
export interface BalanceConvertedEvent {
  id: string;
  type: "balance.converted";
  createdAt: string;
  conversion: {
    id: string;
    fromCurrency: string;
    fromAmount: number;
    toCurrency: string;
    grossAmount: number;
    cost: number;
    creditedAmount: number;
    /** F CFA crédités par unité changée, coût compris. */
    effectiveRate: number;
  };
}

export interface FxModeEvent {
  id: string;
  type: "fx_mode.updated";
  createdAt: string;
  /** Si ce n'est pas vous qui avez changé d'option, prévenez Technas : votre clé a peut-être fuité. */
  fx: { mode: string; previousMode: string; markupPct: number; homeCurrency: string };
}

function parseFxMode(raw: any): FxMode {
  return {
    mode: raw.mode,
    availableModes: raw.available_modes ?? ["none", "local"],
    homeCurrency: raw.home_currency,
    markupPct: raw.markup_pct ?? 0,
    riskAcceptedAt: raw.risk_accepted_at ?? null,
    riskVersion: raw.risk_version,
    risks: raw.risks ?? {},
    countryRules: { allowed: raw.country_rules?.allowed ?? null, excluded: raw.country_rules?.excluded ?? [] },
    countries: (raw.countries ?? []).map((c: any) => ({
      country: c.country,
      name: c.name,
      currency: c.currency,
      available: Boolean(c.available),
      reason: c.reason ?? null,
      rate: c.rate ?? null,
      rateSource: c.rate_source ?? null,
      ratePublishedAt: c.rate_published_at ?? null,
      markupPct: c.markup_pct ?? 0,
      estimatedConversionCostPct: c.estimated_conversion_cost_pct ?? null,
    })),
  };
}

/** `"stripe"` (ancien nom, encore envoyé pendant la transition) devient `"card"`. */
export function normalizeRefundKind(kind: unknown): RefundKind {
  if (kind === "stripe" || kind === "card") return "card";
  if (kind === "external") return "external";
  return "payout";
}

function parseRefund(raw: any): Refund {
  return {
    id: raw.id,
    paymentId: raw.payment_id,
    paymentReference: raw.payment_reference,
    amount: raw.amount,
    sentAmount: raw.sent_amount,
    fee: raw.fee,
    fees: raw.fees,
    balanceDebit: raw.balance_debit,
    currency: raw.currency,
    status: raw.status,
    failure: raw.failure ?? null,
    kind: normalizeRefundKind(raw.kind),
    method: raw.method ?? null,
    note: raw.note ?? null,
    recordedBy: raw.recorded_by ?? null,
    createdAt: raw.created_at,
  };
}

function parseDestinationState(raw: any): PayoutDestinationState {
  return {
    destinations: (raw?.destinations ?? []).map((d: any) => ({
      currency: d.currency,
      current: d.current ? parseDestination(d.current) : null,
      pending: d.pending ? parseDestination(d.pending) : null,
    })),
  };
}

/** Ce que le SDK lit d'une requête au style Node (`IncomingMessage`, Express, Nest). */
export interface NodeLikeRequest extends AsyncIterable<Uint8Array | string> {
  headers: Record<string, string | string[] | undefined>;
  /** Express (`express.raw`) ou un autre parseur : un Buffer ou une chaîne sont acceptés. */
  body?: unknown;
  /** NestJS avec `rawBody: true`. */
  rawBody?: unknown;
}

export interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

/** @internal */
export function toText(raw: string | Uint8Array): string {
  return typeof raw === "string" ? raw : new TextDecoder().decode(raw);
}

/** @internal */
export async function readRawBody(req: NodeLikeRequest): Promise<string | Uint8Array> {
  for (const candidate of [req.rawBody, req.body]) {
    if (typeof candidate === "string" || candidate instanceof Uint8Array) return candidate;
  }
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    // Un parseur JSON est passé avant : le corps brut est perdu, la signature ne peut plus être vérifiée.
    throw new Error(
      "Technas Pay : le corps de la requête a déjà été lu en JSON. Montez la route webhook avec " +
        'express.raw({ type: "application/json" }), ou avant express.json().',
    );
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  const total = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    total.set(c, offset);
    offset += c.length;
  }
  return total;
}

/** Appelle la fonction qui correspond à l'événement. Un type inconnu n'appelle rien. */
async function dispatch(event: TechnasPayEvent, handlers: WebhookHandlers): Promise<void> {
  if (event.type === "payment.completed") await handlers.onCompleted?.(event as PaymentEvent);
  else if (event.type === "payment.failed") await handlers.onFailed?.(event as PaymentEvent);
  else if (event.type === "payment.expired") await handlers.onExpired?.(event as PaymentEvent);
  else if (event.type.startsWith("payout_destination.")) await handlers.onPayoutDestination?.(event as PayoutDestinationEvent);
  else if (event.type.startsWith("refund.")) await handlers.onRefund?.(event as RefundEvent);
  else if (event.type === "balance.topped_up") await handlers.onTopUp?.(event as TopUpEvent);
  else if (event.type.startsWith("settlement.")) await handlers.onSettlement?.(event as SettlementEvent);
  else if (event.type === "balance.converted") await handlers.onBalanceConverted?.(event as BalanceConvertedEvent);
  else if (event.type === "fx_mode.updated") await handlers.onFxModeUpdated?.(event as FxModeEvent);
  else if (event.type === "card_account.updated") await handlers.onCardAccountUpdated?.(event as CardAccountEvent);
  else if (event.type === "account.kyc_required") await handlers.onKycRequired?.(event as KycRequiredEvent);
  // Un type inconnu est acquitté : il ne doit pas être relivré pendant trois jours.
}

// ─── abonnement dégressif par ancienneté ──────────────────────────────────

/** Les réglages d'une offre dégressive : copiés sur l'abonné le jour de son inscription. */
export interface DegressiveRules {
  /** Remise gagnée à chaque échéance payée, en % du prix de départ (10). */
  stepPct: number;
  /** Remise maximale, en % (40) : le plancher. */
  floorPct: number;
  /** Jours de grâce après une échéance ratée ; au-delà, retour au prix de départ (5). */
  graceDays: number;
  periodUnit: "day" | "week" | "month";
  periodCount: number;
}

export interface DegressiveOffer {
  /** Avec `getDegressivePrice` : le pays dont le prix est rendu (`null` : prix par défaut). */
  country: string | null;
  /** `getDegressivePrice` : le pays déduit (donné, ou indicatif du numéro), même sans prix propre. */
  detectedCountry: string | null;
  /** Un prix et une devise par pays ; un pays absent paie le prix par défaut. */
  countryPrices: Record<string, { basePrice: number; currency: string }>;
  slug: string;
  name: string;
  currency: string;
  basePrice: number;
  floorPrice: number;
  rules: DegressiveRules;
  isActive: boolean;
  /** La suite des prix, de la 1re échéance jusqu'au plancher : à afficher avant l'inscription. */
  schedule: { installment: number; amount: number; discountPct: number }[];
}

export type DegressiveState = "new" | "up_to_date" | "in_grace" | "reset" | "cancelled";

export interface DegressiveSubscription {
  id: string;
  /** Le pays dont le prix a été retenu à l'inscription (`null` : prix par défaut). */
  country: string | null;
  offer: string;
  customerRef: string;
  /** `in_grace` : échéance ratée, ancienneté gardée jusqu'à `graceUntil`. `reset` : retour au prix de départ. */
  state: DegressiveState;
  /** Échéances payées d'affilée. */
  seniority: number;
  paidUntil: string | null;
  /** Date limite : payer avant garde l'ancienneté, après on repart du prix de départ. */
  graceUntil: string | null;
  /** Le prix à payer maintenant. `null` si résilié. */
  thisInstallment: { amount: number; currency: string; discountPct: number; dueAt: string } | null;
  /** Le prix de la suivante, si celle-ci est payée à temps. `null` si résilié. */
  nextInstallment: { amount: number; currency: string; discountPct: number } | null;
  basePrice: number;
  floorPrice: number;
  rules: DegressiveRules;
  /** Un paiement rattaché encore en cours : attendez-le avant d'en rattacher un autre. */
  pendingPaymentId: string | null;
  installments: { paymentId: string; amount: number; currency: string; status: "pending" | "paid" | "failed";
    initiatedAt: string; paidAt: string | null }[];
  cancelledAt: string | null;
}

export interface CreateDegressiveOfferInput {
  slug: string;
  name?: string;
  basePrice: number;
  currency: string;
  stepPct?: number;
  floorPct?: number;
  graceDays?: number;
  periodUnit?: "day" | "week" | "month";
  periodCount?: number;
  /** `{ TG: { basePrice: 5000, currency: "XOF" }, FR: { basePrice: 9.99, currency: "EUR" } }`. */
  countryPrices?: Record<string, { basePrice: number; currency: string }>;
}

function countryPricesBody(prices: Record<string, { basePrice: number; currency: string }>) {
  return Object.fromEntries(Object.entries(prices).map(([cc, v]) =>
    [cc.trim().toUpperCase(), { base_price: v.basePrice, currency: v.currency.trim().toUpperCase() }]));
}

function parseDegressiveRules(r: any): DegressiveRules {
  return { stepPct: Number(r.step_pct), floorPct: Number(r.floor_pct), graceDays: r.grace_days,
    periodUnit: r.period_unit, periodCount: r.period_count };
}

function parseDegressiveOffer(raw: any): DegressiveOffer {
  return {
    country: raw.country ?? null, detectedCountry: raw.detected_country ?? null,
    countryPrices: Object.fromEntries(Object.entries(raw.country_prices ?? {}).map(([cc, v]: [string, any]) =>
      [cc, { basePrice: Number(v.base_price), currency: v.currency }])),
    slug: raw.slug, name: raw.name, currency: raw.currency, basePrice: Number(raw.base_price),
    floorPrice: Number(raw.floor_price), rules: parseDegressiveRules(raw.rules), isActive: raw.is_active,
    schedule: (raw.schedule ?? []).map((l: any) => ({ installment: l.installment, amount: Number(l.amount),
      discountPct: Number(l.discount_pct) })),
  };
}

function parseDegressiveSubscription(raw: any): DegressiveSubscription {
  const tranche = (t: any) => t && { amount: Number(t.amount), currency: t.currency, discountPct: Number(t.discount_pct) };
  return {
    id: raw.id, country: raw.country ?? null, offer: raw.offer, customerRef: raw.customer_ref, state: raw.state, seniority: raw.seniority,
    paidUntil: raw.paid_until ?? null, graceUntil: raw.grace_until ?? null,
    thisInstallment: raw.this_installment ? { ...tranche(raw.this_installment), dueAt: raw.this_installment.due_at } : null,
    nextInstallment: raw.next_installment ? tranche(raw.next_installment) : null,
    basePrice: Number(raw.base_price), floorPrice: Number(raw.floor_price), rules: parseDegressiveRules(raw.rules),
    pendingPaymentId: raw.pending_payment_id ?? null,
    installments: (raw.installments ?? []).map((e: any) => ({ paymentId: e.partner_payment_id, amount: Number(e.amount),
      currency: e.currency, status: e.status, initiatedAt: e.initiated_at, paidAt: e.paid_at ?? null })),
    cancelledAt: raw.cancelled_at ?? null,
  };
}

export function createTechnasPay(options: TechnasPayOptions) {
  // Lu au premier appel : `next build` importe ce module sans les variables de production.
  let parsed: ParsedSecret | undefined;
  const secrets = () => (parsed ??= parseSecret(options.secret));
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const tolerance = options.webhookToleranceSeconds ?? DEFAULT_TOLERANCE_S;
  const defaultCurrency = options.defaultCurrency?.trim().toUpperCase() || undefined;

  // Jamais de devise devinée. Sans devise ni pays connu, Technas fait choisir son pays au payeur.
  // Un pays hors zone franc CFA sans devise est refusé par Technas (`currency_conversion_unavailable`).
  function resolveCurrency(input: AskForPaymentInput): string | undefined {
    const explicit = input.currency?.trim().toUpperCase();
    if (explicit) return explicit;
    const country = input.customer?.country?.trim();
    if (country) return currencyForCountry(country);
    return defaultCurrency;
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { apiKey } = secrets();
    const doFetch = options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...options.requestInit,
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new TechnasPayError("network_error", "Service de paiement injoignable", 0);
    }
    const data: any = await response.json().catch(() => null);
    if (!response.ok) {
      throw new TechnasPayError(
        data?.code ?? "request_failed",
        data?.message ?? `Réponse HTTP ${response.status}`,
        response.status,
        data?.errors,
        {
          ...(data?.missing_amount !== undefined ? { missingAmount: data.missing_amount } : {}),
          ...(data?.currency !== undefined ? { currency: data.currency } : {}),
          ...(data?.refundable_amount !== undefined ? { refundableAmount: data.refundable_amount } : {}),
          ...(data?.reason !== undefined ? { reason: data.reason } : {}),
          ...(data?.risk !== undefined ? { risk: data.risk } : {}),
          ...(data?.account_status !== undefined ? { accountStatus: data.account_status } : {}),
          ...(data?.console_url !== undefined ? { consoleUrl: data.console_url } : {}),
          ...(data?.version !== undefined ? { version: data.version } : {}),
          ...(data?.minimum_amount !== undefined ? { minimumAmount: data.minimum_amount } : {}),
          ...(data?.expected_amount !== undefined ? { expectedAmount: Number(data.expected_amount) } : {}),
        },
      );
    }
    return data as T;
  }

  /** Vérifie la signature sur le corps BRUT et rend l'événement. */
  async function verifyWebhook(rawBody: string, signatureHeader: string | null): Promise<TechnasPayEvent> {
    const match = /^t=(\d+),s=([0-9a-f]+)$/i.exec(signatureHeader ?? "");
    if (!match) throw new WebhookVerificationError("Signature absente ou mal formée");
    const timestamp = Number(match[1]);
    if (Math.abs(Date.now() / 1000 - timestamp) > tolerance) {
      throw new WebhookVerificationError("Signature trop ancienne");
    }
    const expected = await hmacHex(secrets().webhookSecret, `${timestamp}.${rawBody}`);
    if (!constantTimeEqual(expected, match[2]!.toLowerCase())) {
      throw new WebhookVerificationError("Signature invalide");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawBody);
    } catch {
      throw new WebhookVerificationError("Webhook illisible");
    }
    return parseEvent(raw);
  }

  const api = {
    /** Crée la demande de paiement. Redirigez ensuite le client vers `checkoutUrl`. */
    async askForPayment(input: AskForPaymentInput): Promise<Payment & { checkoutUrl: string }> {
      const method: PaymentMethod = input.method ?? "mobile_money";
      if (method !== "mobile_money" && method !== "card") {
        throw new TechnasPayError("invalid_request", 'method vaut "mobile_money" ou "card"', 0);
      }
      if (!Number.isFinite(input.amount) || input.amount <= 0) {
        throw new TechnasPayError("invalid_amount", "amount doit être positif (5000 = 5 000 FCFA, 12.5 = 12,50 €)", 0);
      }
      if (method === "mobile_money" && !Number.isInteger(input.amount)) {
        throw new TechnasPayError("invalid_amount", "amount doit être un entier pour le mobile money (5000 = 5 000 FCFA)", 0);
      }
      const currency = resolveCurrency(input);
      if (method === "card" && !currency) {
        throw new TechnasPayError("currency_required", "currency est obligatoire pour un paiement par carte (EUR, XOF…)", 0);
      }
      const raw = await call<any>("POST", "/v1/payments", {
        amount: input.amount,
        ...(method === "card" ? { method } : {}),
        ...(currency ? { currency } : {}),
        reference: input.reference,
        customer: input.customer,
        return_url: input.returnUrl,
        description: input.description,
        metadata: input.metadata ?? {},
        ...(input.allowedCountries ? { allowed_countries: input.allowedCountries } : {}),
        ...(input.excludedCountries ? { excluded_countries: input.excludedCountries } : {}),
        ...(input.askCountry ? { ask_country: true } : {}),
        ...(input.fees ? { fees: input.fees } : {}),
        ...(input.networks?.length ? { networks: input.networks } : {}),
      });
      return parsePayment(raw) as Payment & { checkoutUrl: string };
    },

    async getPayment(id: string): Promise<Payment> {
      return parsePayment(await call<any>("GET", `/v1/payments/${paymentSegment(id)}`));
    },

    /**
     * Annule DÉFINITIVEMENT un paiement que personne n'a commencé à payer (le client change
     * d'offre) : rendu `expired`, sans lien (`checkoutUrl` null), avec `canceledAt`. Rejouer rend
     * le même résultat. Erreurs (409) : `payment_already_completed` (il est payé : relisez-le, ne
     * créez rien), `payment_failed_page_open` (échoué, rien en cours, page ouverte jusqu'à
     * `expires_at` : créez le nouvel essai) et `payment_in_progress` (une demande est en cours chez l'opérateur : ne créez
     * PAS de second paiement, réessayez plus tard ou attendez l'avis de l'issue).
     */
    async cancelPayment(id: string): Promise<Payment> {
      return parsePayment(await call<any>("POST", `/v1/payments/${paymentSegment(id)}/cancel`, {}));
    },

    /** Pour rattraper un webhook manqué. */
    async getPaymentByReference(reference: string): Promise<Payment> {
      return parsePayment(await call<any>("GET", `/v1/payments?reference=${encodeURIComponent(reference)}`));
    },

    /** Vos paiements, du plus récent au plus ancien, par pages. */
    async listTransactions(
      options: { limit?: number; status?: Exclude<PaymentStatus, "creating">; cursor?: string } = {},
    ): Promise<{ items: Payment[]; nextCursor: string | null }> {
      const query = new URLSearchParams();
      if (options.limit !== undefined) query.set("limit", String(options.limit));
      if (options.status) query.set("status", options.status);
      if (options.cursor) query.set("cursor", options.cursor);
      const suffix = query.size ? `?${query}` : "";
      const raw = await call<any>("GET", `/v1/transactions${suffix}`);
      return { items: raw.items.map(parsePayment), nextCursor: raw.next_cursor ?? null };
    },

    /**
     * Rembourse un paiement `completed` : l'argent repart au numéro qui a payé.
     * Sans `amount`, tout ce qui reste remboursable. Votre solde est débité tout de suite
     * (`balanceDebit`) ; la commission Technas n'est pas rendue. `fees` : `"partner"`
     * (défaut : le client reçoit tout, les frais s'ajoutent au débit) ou `"customer"`.
     * Rejouer le même appel ne rembourse pas deux fois. Deux remboursements partiels
     * identiques et voulus : donnez à chacun sa `reference`.
     * C'est à vous de prévenir le client.
     */
    async refund(
      paymentId: string,
      options: { amount?: number; fees?: RefundFees; reference?: string } = {},
    ): Promise<Refund> {
      // Décimales acceptées pour un paiement par carte (12.5 €) ; Technas refuse un remboursement
      // mobile money non entier (`invalid_amount`).
      if (options.amount !== undefined && (!Number.isFinite(options.amount) || options.amount <= 0)) {
        throw new TechnasPayError("invalid_amount", "amount doit être positif (5000 = 5 000 FCFA, 12.5 = 12,50 €)", 0);
      }
      if (options.fees !== undefined && options.fees !== "partner" && options.fees !== "customer") {
        throw new TechnasPayError("invalid_request", 'fees vaut "partner" ou "customer"', 0);
      }
      const raw = await call<any>("POST", `/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
        ...(options.amount !== undefined ? { amount: options.amount } : {}),
        fees: options.fees ?? "partner",
        ...(options.reference ? { reference: options.reference } : {}),
      });
      return parseRefund(raw);
    },

    /**
     * Enregistre un remboursement que vous avez fait HORS Technas (Flooz, T-Money, espèces…).
     * Aucun argent ne bouge, votre solde ne change pas. Il compte dans le plafond : avec
     * les remboursements de `refund`, jamais plus que le montant payé. Rejouer le même
     * appel n'enregistre pas deux fois.
     */
    async recordExternalRefund(
      paymentId: string,
      input: { amount: number; method: string; note?: string; recordedBy?: string; reference?: string },
    ): Promise<Refund> {
      if (!Number.isInteger(input.amount) || input.amount <= 0) {
        throw new TechnasPayError("invalid_amount", "amount doit être un entier positif (5000 = 5 000 FCFA)", 0);
      }
      if (!input.method?.trim()) {
        throw new TechnasPayError("invalid_request", 'method est obligatoire : "Flooz", "Espèces"…', 0);
      }
      const raw = await call<any>("POST", `/v1/payments/${encodeURIComponent(paymentId)}/external-refunds`, {
        amount: input.amount,
        method: input.method.trim(),
        ...(input.note ? { note: input.note } : {}),
        ...(input.recordedBy ? { recorded_by: input.recordedBy } : {}),
        ...(input.reference ? { reference: input.reference } : {}),
      });
      return parseRefund(raw);
    },

    async getRefund(refundId: string): Promise<Refund> {
      return parseRefund(await call<any>("GET", `/v1/refunds/${encodeURIComponent(refundId)}`));
    },

    /**
     * Recharge votre solde par mobile money, sans commission : ouvrez `checkoutUrl`.
     * Le crédit arrive avec le webhook `balance.topped_up`.
     */
    async topUpBalance(input: { amount: number; currency: string; returnUrl?: string }): Promise<TopUp> {
      if (!Number.isInteger(input.amount) || input.amount <= 0) {
        throw new TechnasPayError("invalid_amount", "amount doit être un entier positif (5000 = 5 000 FCFA)", 0);
      }
      const raw = await call<any>("POST", "/v1/balance/top-ups", {
        amount: input.amount,
        currency: input.currency,
        ...(input.returnUrl ? { return_url: input.returnUrl } : {}),
      });
      return {
        id: raw.id,
        amount: raw.amount,
        currency: raw.currency,
        status: raw.status,
        checkoutUrl: raw.checkout_url,
        testMode: Boolean(raw.test_mode),
        createdAt: raw.created_at,
        completedAt: raw.completed_at ?? null,
      };
    },

    /** Votre option hors zone CFA, ses risques en clair, vos règles de pays, les pays ouverts. */
    async getFxMode(): Promise<FxMode> {
      return parseFxMode(await call<any>("GET", "/v1/fx"));
    },

    /**
     * Choisit votre option hors zone CFA. Pour `local` ou `converted`, `acceptRisk: true` est
     * obligatoire : lisez d'abord `(await getFxMode()).risks`. Technas ne couvre aucun risque.
     * Seules les options de `(await getFxMode()).availableModes` sont acceptées : aujourd'hui
     * `none` et `local` ; `converted` lève `fx_mode_unavailable`.
     * `markupPct` (0 à 20) : supplément de change payé par le client, qui vous revient.
     */
    async setFxMode(input: {
      mode: "none" | "local" | "converted";
      acceptRisk?: boolean;
      markupPct?: number;
      homeCurrency?: "XOF" | "XAF";
    }): Promise<FxMode> {
      return parseFxMode(await call<any>("PUT", "/v1/fx", {
        mode: input.mode,
        accept_risk: input.acceptRisk === true,
        ...(input.markupPct !== undefined ? { markup_pct: input.markupPct } : {}),
        ...(input.homeCurrency ? { home_currency: input.homeCurrency } : {}),
      }));
    },

    /** Où vous vendez, pour tous vos paiements : pays autorisés (absent : tous) et exclus. Codes ISO. */
    /**
     * Les moyens et réseaux ouverts pour votre compte (par pays, `country` facultatif), ce que
     * vous avez activé (`enabled`) et votre ordre d'affichage. Pour construire votre propre
     * choix de paiement, ou vos réglages.
     */
    async getPaymentMethods(country?: string): Promise<PaymentMethods> {
      const q = country ? `?country=${encodeURIComponent(country.trim().toUpperCase())}` : "";
      const r = await call<any>("GET", `/v1/payment-methods${q}`);
      return { methods: r.methods ?? [], networks: r.networks ?? [], networkOrder: r.network_order ?? [],
        methodOrder: r.method_order ?? null, methodOrderSettings: r.method_order_settings ?? null };
    },

    /**
     * Activer ou éteindre des moyens et des réseaux, et fixer l'ordre d'affichage sur la page de
     * paiement. Un champ absent ne change pas ; `networks: null` = tous les réseaux.
     */
    async setPaymentMethods(input: {
      methods?: PaymentMethod[] | null;
      networks?: Network[] | null;
      networkOrder?: Network[];
      /** Ordre des moyens par pays (`default` ou code pays). Un ordre, jamais un filtre. */
      methodOrder?: Record<string, PaymentMethod[]>;
    }): Promise<PaymentMethods> {
      const r = await call<any>("PUT", "/v1/payment-methods", {
        ...(input.methods !== undefined ? { methods: input.methods } : {}),
        ...(input.networks !== undefined ? { networks: input.networks } : {}),
        ...(input.networkOrder !== undefined ? { network_order: input.networkOrder } : {}),
        ...(input.methodOrder !== undefined ? { method_order: input.methodOrder } : {}),
      });
      return { methods: r.methods ?? [], networks: r.networks ?? [], networkOrder: r.network_order ?? [],
        methodOrder: r.method_order ?? null, methodOrderSettings: r.method_order_settings ?? null };
    },

    async setCountryRules(rules: { allowed?: string[] | null; excluded?: string[] }): Promise<{ allowed: string[] | null; excluded: string[] }> {
      return call<any>("PUT", "/v1/country-rules", { allowed: rules.allowed ?? null, excluded: rules.excluded ?? [] });
    },

    /**
     * Ouvre (ou reprend) votre compte de paiement par carte, et rend le lien où le RESPONSABLE donne
     * son identité et sa banque au prestataire carte. À appeler au clic sur « Activer la carte » :
     * le lien expire en quelques minutes. `country` (le vôtre, ex. "FR") est requis la première fois.
     * Une fois l'inscription finie, le même appel rend son tableau de bord (`kind: "dashboard"`).
     * `refreshUrl` : où il revient si le lien a expiré ; rappelez alors cette méthode.
     */
    async startCardOnboarding(input: {
      country?: string;
      email?: string;
      businessType?: "individual" | "company" | "non_profit";
      returnUrl: string;
      refreshUrl: string;
    }): Promise<CardOnboardingLink> {
      const raw = await call<any>("POST", "/v1/card/onboarding", {
        ...(input.country ? { country: input.country.trim().toUpperCase() } : {}),
        ...(input.email ? { email: input.email } : {}),
        ...(input.businessType ? { business_type: input.businessType } : {}),
        return_url: input.returnUrl,
        refresh_url: input.refreshUrl,
      });
      return { url: raw.url, kind: raw.kind, expiresAt: raw.expires_at ?? null, account: parseCardAccount(raw.account) };
    },

    /** L'état de votre compte carte, relu chez le prestataire. `canAcceptPayments` décide de tout. */
    async getCardAccount(): Promise<CardAccount> {
      return parseCardAccount(await call<any>("GET", "/v1/card/account"));
    },

    /**
     * Le tableau de bord de votre compte carte (virements, banque, litiges). Le responsable s'y
     * connecte avec SES identifiants du compte carte (choisis à l'inscription) ; ce n'est pas un
     * lien à usage unique.
     */
    async getCardDashboardLink(): Promise<{ url: string }> {
      const raw = await call<any>("POST", "/v1/card/dashboard-link", {});
      return { url: raw.url };
    },

    /**
     * Le seuil d'identité du compte : où il en est (`stage`), le cumul encaissé, le seuil et
     * l'échéance, et `consoleUrl` où le responsable dépose sa pièce. À montrer au MARCHAND, jamais
     * au client final.
     */
    async getAccountKyc(): Promise<AccountKyc> {
      return parseAccountKyc(await call<any>("GET", "/v1/account/kyc"));
    },

    /**
     * Le devis : pour un montant, ce que le client paiera (`customerTotal`, à afficher) et ce
     * que vous recevrez (`netAmount`), réseau par réseau. Ne crée aucun paiement ; un paiement
     * créé ensuite avec le même montant, le même pays et le même `fees` rend les mêmes montants.
     *
     * ```ts
     * const q = await pay.quote({ amount: 200, country: "TG", fees: "customer" });
     * q.customerTotal; // 214 : le client paie 214, vous recevez 200
     * ```
     */
    async quote(input: QuoteInput): Promise<Quote> {
      return parseQuote(
        await call<any>("POST", "/v1/quotes", {
          amount: input.amount,
          ...(input.method ? { method: input.method } : {}),
          ...(input.country ? { country: input.country.trim().toUpperCase() } : {}),
          ...(input.network ? { network: input.network } : {}),
          ...(input.currency ? { currency: input.currency.trim().toUpperCase() } : {}),
          ...(input.fees ? { fees: input.fees } : {}),
        }),
      );
    },

    /** Même chose que `quote` : combien le client paiera, combien vous recevrez. */
    async getFees(input: QuoteInput): Promise<Quote> {
      return api.quote(input);
    },

    /**
     * Le prix affiché FIXE : le plus petit prix rond qui vous laisse au moins `receive`, quel
     * que soit le réseau du client. Créez ensuite le paiement avec ce prix et `fees: "partner"`
     * (jamais `"customer"` : le client paierait le prix PLUS les frais).
     *
     * ```ts
     * const d = await pay.displayPrice({ receive: 1000, countries: ["TG", "BJ"], roundTo: 50 });
     * d.byCountry.TG.price; // le prix à afficher au Togo
     * d.everywhere?.price;  // un seul prix valable dans les deux pays
     * await pay.askForPayment({ amount: d.byCountry.TG.price, fees: "partner", ... });
     * ```
     */
    async displayPrice(input: DisplayPriceInput): Promise<DisplayPrice> {
      return parseDisplayPrice(
        await call<any>("POST", "/v1/display-price", {
          receive: input.receive,
          ...(input.country ? { country: input.country.trim().toUpperCase() } : {}),
          ...(input.countries?.length ? { countries: input.countries.map((c) => c.trim().toUpperCase()) } : {}),
          ...(input.currency ? { currency: input.currency.trim().toUpperCase() } : {}),
          ...(input.roundTo ? { round_to: input.roundTo } : {}),
        }),
      );
    },

    /** Même chose que `displayPrice`. */
    async getDisplayPrice(input: DisplayPriceInput): Promise<DisplayPrice> {
      return api.displayPrice(input);
    },

    // ─── abonnement dégressif (fermé tant que Technas ne l'a pas ouvert sur votre compte :
    // `degressive_disabled` ou `degressive_not_enabled`, HTTP 403) ───

    /** Crée une offre dégressive : -`stepPct` % à chaque échéance payée, jusqu'à -`floorPct` %. */
    async createDegressiveOffer(input: CreateDegressiveOfferInput): Promise<DegressiveOffer> {
      return parseDegressiveOffer(await call<any>("POST", "/v1/degressive/offers", {
        slug: input.slug,
        ...(input.name ? { name: input.name } : {}),
        base_price: input.basePrice,
        currency: input.currency.trim().toUpperCase(),
        ...(input.stepPct !== undefined ? { step_pct: input.stepPct } : {}),
        ...(input.floorPct !== undefined ? { floor_pct: input.floorPct } : {}),
        ...(input.graceDays !== undefined ? { grace_days: input.graceDays } : {}),
        ...(input.periodUnit ? { period_unit: input.periodUnit } : {}),
        ...(input.periodCount !== undefined ? { period_count: input.periodCount } : {}),
        ...(input.countryPrices ? { country_prices: countryPricesBody(input.countryPrices) } : {}),
      }));
    },

    async listDegressiveOffers(): Promise<DegressiveOffer[]> {
      return (await call<any[]>("GET", "/v1/degressive/offers")).map(parseDegressiveOffer);
    },

    /** L'offre et `schedule`, la suite des prix jusqu'au plancher. */
    async getDegressiveOffer(slug: string): Promise<DegressiveOffer> {
      return parseDegressiveOffer(await call<any>("GET", `/v1/degressive/offers/${encodeURIComponent(slug)}`));
    },

    /**
     * L'offre au prix du pays de l'acheteur : `country`, sinon l'indicatif de `phone` (« +228… »),
     * sinon le prix par défaut. Le numéro part dans le corps, jamais dans l'URL.
     */
    async getDegressivePrice(slug: string, buyer: { country?: string; phone?: string } = {}): Promise<DegressiveOffer> {
      return parseDegressiveOffer(await call<any>("POST", `/v1/degressive/offers/${encodeURIComponent(slug)}/price`, {
        ...(buyer.country ? { country: buyer.country.trim().toUpperCase() } : {}),
        ...(buyer.phone ? { phone: buyer.phone } : {}),
      }));
    },

    /** Remplace les prix par pays. Les abonnés déjà inscrits gardent leur prix. */
    async setDegressiveCountryPrices(slug: string,
      countryPrices: Record<string, { basePrice: number; currency: string }>): Promise<DegressiveOffer> {
      return parseDegressiveOffer(await call<any>("PUT", `/v1/degressive/offers/${encodeURIComponent(slug)}/country-prices`,
        { country_prices: countryPricesBody(countryPrices) }));
    },

    /** Inscrit votre client (`customerRef`, votre identifiant) à une offre, au prix de son pays. Idempotent. */
    async subscribeDegressive(input: { offer: string; customerRef: string; country?: string; phone?: string }): Promise<DegressiveSubscription> {
      return parseDegressiveSubscription(await call<any>("POST", "/v1/degressive/subscriptions", {
        offer: input.offer, customer_ref: input.customerRef,
        ...(input.country ? { country: input.country.trim().toUpperCase() } : {}),
        ...(input.phone ? { phone: input.phone } : {}),
      }));
    },

    /** Prix de cette échéance, prix de la suivante, date limite de grâce. À afficher AVANT le paiement. */
    async getDegressiveSubscription(id: string): Promise<DegressiveSubscription> {
      return parseDegressiveSubscription(await call<any>("GET", `/v1/degressive/subscriptions/${paymentSegment(id)}`));
    },

    /**
     * Rattache un paiement créé par `askForPayment` avec EXACTEMENT `thisInstallment.amount`.
     * `installment_amount_mismatch` : `error.details.expectedAmount` donne le bon prix.
     * Un paiement qui échoue ne fait rien perdre : relancez-en un, seul le délai de grâce tranche.
     */
    async attachDegressiveInstallment(id: string, paymentId: string): Promise<DegressiveSubscription> {
      return parseDegressiveSubscription(await call<any>("POST",
        `/v1/degressive/subscriptions/${paymentSegment(id)}/installments`, { partner_payment_id: paymentId }));
    },

    async cancelDegressiveSubscription(id: string): Promise<DegressiveSubscription> {
      return parseDegressiveSubscription(await call<any>("POST", `/v1/degressive/subscriptions/${paymentSegment(id)}/cancel`, {}));
    },

    /**
     * La grille des frais, par pays ouvert et par réseau : pourcentage, minimum, commission
     * Technas, estimation des frais de l'opérateur, et un exemple à 1 000 dans chaque mode.
     */
    async getRates(country?: string): Promise<Rates> {
      const q = country ? `?country=${encodeURIComponent(country.trim().toUpperCase())}` : "";
      return parseRates(await call<any>("GET", `/v1/rates${q}`));
    },

    /** Même chose que `getRates`. */
    async rates(country?: string): Promise<Rates> {
      return api.getRates(country);
    },


    /** Ce que Technas vous doit, par devise. */
    async getBalance(): Promise<Balance[]> {
      return call<Balance[]>("GET", "/v1/balance");
    },

    async getSettlements(): Promise<Settlement[]> {
      const rows = await call<any[]>("GET", "/v1/settlements");
      return rows.map((r) => ({
        id: r.id,
        amount: r.amount,
        fee: r.fee ?? 0,
        currency: r.currency,
        status: r.status,
        createdAt: r.created_at,
      }));
    },

    /** Les réseaux mobile money qui acceptent un reversement dans ce pays. */
    async getPayoutNetworks(country: string): Promise<PayoutNetwork[]> {
      return call<PayoutNetwork[]>("GET", `/v1/payout-networks?country=${encodeURIComponent(country)}`);
    },

    /** Vos numéros de reversement, un par devise, et les changements en attente. */
    async getPayoutDestination(): Promise<PayoutDestinationState> {
      return parseDestinationState(await call<any>("GET", "/v1/payout-destination"));
    },

    /**
     * Demande que vos reversements dans la devise de ce réseau arrivent sur ce numéro.
     * RIEN ne change avant que le responsable de votre compte ait cliqué le lien reçu
     * par e-mail (valable 24 h). Premier numéro de la devise : actif au clic ; changement :
     * actif 48 h après, annoncé par un webhook `payout_destination.change_scheduled`.
     * Reposer le numéro actif annule un changement en attente.
     */
    async setPayoutDestination(destination: PayoutDestination): Promise<PayoutDestinationState> {
      return parseDestinationState(
        await call<any>("PUT", "/v1/payout-destination", {
          country: destination.country,
          network: destination.network,
          phone: destination.phone,
          beneficiary_name: destination.beneficiaryName,
        }),
      );
    },

    verifyWebhook,

    /**
     * Fabrique un webhook signé pour tester votre route sans attendre un vrai envoi : le corps
     * et les en-têtes, à poster avec votre outil de test (supertest, `fastify.inject`…).
     * Refusé avec un secret réel.
     */
    async createTestWebhookPayload(
      type: PaymentEvent["type"],
      payment: { reference: string; amount: number; currency: string; commission?: number; metadata?: Record<string, unknown> },
    ): Promise<{ body: string; headers: Record<string, string> }> {
      if (secrets().mode !== "test") {
        throw new TechnasPayError("test_only", "createTestWebhook exige un secret tps_test_", 0);
      }
      const commission = payment.commission ?? 0;
      const completed = type === "payment.completed";
      const expired = type === "payment.expired";
      const now = new Date().toISOString();
      const crypto = await webCrypto();
      const body = JSON.stringify({
        id: crypto.randomUUID(),
        type,
        created_at: now,
        data: {
          id: crypto.randomUUID(),
          reference: payment.reference,
          status: completed ? "completed" : expired ? "expired" : "failed",
          amount: payment.amount,
          currency: payment.currency,
          commission,
          net_amount: payment.amount - commission,
          metadata: payment.metadata ?? {},
          completed_at: completed ? now : null,
          expires_at: now,
          expired_at: expired ? now : null,
        },
      });
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = await hmacHex(secrets().webhookSecret, `${timestamp}.${body}`);
      return { body, headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: `t=${timestamp},s=${signature}` } };
    },

    /**
     * Le même webhook de test, sous forme de `Request` (frameworks à la norme fetch : Next.js,
     * Hono, Remix…) : `await POST(await pay.createTestWebhook(...))`.
     */
    async createTestWebhook(
      type: PaymentEvent["type"],
      payment: { reference: string; amount: number; currency: string; commission?: number; metadata?: Record<string, unknown> },
      url = "http://localhost/api/technas-pay",
    ): Promise<Request> {
      const { body, headers } = await api.createTestWebhookPayload(type, payment);
      return new Request(url, { method: "POST", body, headers });
    },

    /**
     * Mode test seulement : fait ce que ferait le payeur sur la page de test, sans navigateur.
     * `"completed"` (payé), `"failed"` (refusé, pas définitif) ou `"expired"` (lien fermé :
     * définitif). Le vrai webhook signé part ensuite vers votre route, comme en réel.
     * Rend le paiement tel que Technas le voit après coup.
     */
    async simulateTestPayment(paymentId: string, outcome: "completed" | "failed" | "expired"): Promise<Payment> {
      if (secrets().mode !== "test") {
        throw new TechnasPayError("test_only", "simulateTestPayment exige un secret tps_test_", 0);
      }
      if (!["completed", "failed", "expired"].includes(outcome)) {
        throw new TechnasPayError("invalid_outcome", "outcome : completed, failed ou expired", 0);
      }
      const doFetch = options.fetch ?? fetch;
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/test-checkout/${encodeURIComponent(paymentId)}/${outcome}`, {
          ...options.requestInit,
          method: "POST",
          // Un paiement réussi renvoie vers votre returnUrl : on ne la suit pas.
          redirect: "manual",
        });
      } catch {
        throw new TechnasPayError("network_error", "Service de paiement injoignable", 0);
      }
      if (response.status === 404) {
        throw new TechnasPayError("payment_not_found", "Paiement de test introuvable", 404);
      }
      return api.getPayment(paymentId);
    },

    /**
     * Pour tout framework : vérifie la signature sur le corps BRUT, appelle la bonne fonction,
     * et rend la réponse à renvoyer. Signature refusée → `{ status: 400 }`, aucune fonction
     * appelée. Une erreur de vos fonctions est relancée : répondez alors 5xx, Technas relivrera.
     */
    async handleWebhook(
      rawBody: string | Uint8Array,
      signatureHeader: string | null | undefined,
      handlers: WebhookHandlers,
    ): Promise<{ status: 200 | 400; body: { received: true } | { error: "invalid_signature" }; event?: TechnasPayEvent }> {
      let event: TechnasPayEvent;
      try {
        event = await verifyWebhook(toText(rawBody), signatureHeader ?? null);
      } catch (error) {
        if (error instanceof WebhookVerificationError) return { status: 400, body: { error: "invalid_signature" } };
        throw error;
      }
      await dispatch(event, handlers);
      return { status: 200, body: { received: true }, event };
    },

    /**
     * Route à la norme fetch (`Request` → `Response`) : Next.js App Router, Hono, Remix,
     * SvelteKit, Bun, Deno… `export const POST = pay.webhookHandler({...})`.
     */
    webhookHandler(handlers: WebhookHandlers) {
      return async (request: Request): Promise<Response> => {
        const result = await api.handleWebhook(await request.text(), request.headers.get(SIGNATURE_HEADER), handlers);
        return Response.json(result.body, { status: result.status });
      };
    },

    /**
     * Route au style Node (`req`, `res`, `next`) : Express, Connect, `node:http`, NestJS.
     * Montez-la AVANT tout `express.json()` sur ce chemin, ou avec `express.raw({ type: "application/json" })` :
     * la signature porte sur le corps brut. NestJS : `NestFactory.create(App, { rawBody: true })`.
     * `app.post("/api/technas-pay", pay.nodeHandler({ onCompleted }))`
     */
    nodeHandler(handlers: WebhookHandlers) {
      return async (req: NodeLikeRequest, res: NodeLikeResponse, next?: (error?: unknown) => void): Promise<void> => {
        try {
          const raw = await readRawBody(req);
          const header = req.headers[SIGNATURE_HEADER];
          const result = await api.handleWebhook(raw, Array.isArray(header) ? header[0] : header, handlers);
          res.statusCode = result.status;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(result.body));
        } catch (error) {
          if (next) return next(error);
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "handler_failed" }));
        }
      };
    },

    /**
     * Routes toutes faites pour votre app (technas_pay_flutter) : démarrer le paiement d'une
     * commande, relire son statut, les moyens ouverts, et le webhook. Vous ne fournissez que
     * `authorize` (votre authentification) et `resolveOrder` (la commande relue en base).
     */
    appRoutes<User>(routeOptions: AppRoutesOptions<User>) {
      return createAppRoutes<User>(api, routeOptions);
    },
  };
  return api;
}

export type TechnasPay = ReturnType<typeof createTechnasPay>;
