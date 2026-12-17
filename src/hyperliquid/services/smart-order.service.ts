import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';

import {
  BatchProtectiveOrders,
  DecimalString,
  ExistingProtectiveOrder,
  HLFrontendOpenOrder,
  HLModifyInput,
  HLOid,
  HLOrderDetails,
  HLOrderStatusData,
  HLOrderStatusResponse,
  HLPerpMarketExtended,
  HLPlaceOrderResponse,
  HLProtectiveKind,
  HLSuccessResponse,
  HLTif,
  InstantOrderParams,
  NormalizedProtectiveOrder,
  ProtectiveOrderParams,
  roundDecimal,
  SmartOrderResponse,
  WaitOrderStatusOptions,
} from '@syldel/hl-shared-types';
import { HyperliquidApiPrivateInfoService } from './hyperliquid-api-private-info.service';
import { HyperliquidApiPublicInfoService } from './hyperliquid-api-public-info.service';
import { HyperliquidApiTradeService } from './hyperliquid-api-trade.service';
import { DecimalUtilsService } from '../utils/decimal-utils.service';
import { PriceMathService } from './price-math.service';
import { AssetRegistryService } from './asset-registry.service';
import { ValueFormatterService } from './value-formatter.service';
import { HyperliquidGatewayException } from '../exceptions/hyperliquid-gateway.exception';
import { HyperliquidCollateralService } from './hyperliquid-collateral.service';
import { PositionLevelOrder } from '../utils/position-level-order';
import { INSTANT_ORDER_LIMITS } from '../dtos/instant-order.dtos';

/** Un refus de débit, d'Hyperliquid ou du garde local : rien ne se relance (`docs/rate-limits.md`). */
const isRateLimitRefusal = (error: unknown): boolean =>
  error instanceof HttpException &&
  error.getStatus() === Number(HttpStatus.TOO_MANY_REQUESTS);

/**
 * Les relectures d'un ordre après la demande de son annulation, tant qu'il se lit encore `open` : trois au plus, à 2 s.
 * Sur les ordres ordinaires relevés (4 ALO annulés, 2026-10-18 et 2026-10-20), la première disait déjà `canceled`.
 */
const READS_AFTER_CANCEL = { max: 3, intervalMs: 2_000 } as const;

/** Le message d'une erreur, et sa cause : `fetch failed` seul ne dit pas `ECONNRESET`. */
const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(JSON.stringify(error));
  const { cause } = error;
  return cause instanceof Error
    ? `${error.message} (${cause.message})`
    : error.message;
};

/**
 * Un TP/SL « de position » ne porte ni taille ni choix de forme : de quoi dire où et dans quel sens. Voir
 * `docs/position-level-orders.md`.
 */
type PositionProtectiveParams = Pick<
  ProtectiveOrderParams,
  'assetName' | 'kind' | 'isBuy' | 'price'
>;

/**
 * Le prix limite `p` d'un ordre protecteur AU MARCHÉ : la borne que l'exchange recalculera lui-même.
 *
 * **Pour un déclencheur au marché, Hyperliquid ignore `p`** (mesuré le 2026-10-18 sur l'historique
 * du compte : 26 stops et take-profits au marché déclenchés, BTC et SOL, achats et ventes). Quel
 * que soit le `p` posé — le déclencheur lui-même, comme ce gateway le faisait avant, +8 %, ou
 * ses 90 % —, la ligne `filled` de l'ordre déclenché porte une borne de **déclencheur × 0,9 pour
 * une vente, × 1,1 pour un achat** : sa propre tolérance de glissement de 10 %, celle de sa doc.
 *
 * **L'arrondi, tel qu'il se lit sur ses ordres** : un achat est tronqué, une vente est tronquée
 * puis relevée d'un tick — y compris quand le produit tombe juste (78130 × 0,9 = 70317, il écrit
 * 70318 ; 79960 × 1,1 = 87956, il écrit 87956). Cela reproduit les 26 ordres de l'historique, les
 * deux produits exacts compris. ⚠️ Déduit de ces ordres, pas documenté ; la raison du tick de plus
 * pour une vente est inconnue, et les deux produits exacts sont des entiers BTC.
 *
 * Le champ reste obligatoire dans le format d'ordre. On y met donc ce que l'exchange recalculera,
 * pour que l'ordre au repos se lise comme l'ordre qui sera exécuté — et non plus `triggerPx`, qui
 * donnait à un stop au marché une limite qu'il n'a pas. Ce n'est **pas** une protection que
 * nous ajoutons : sans effet sur l'exécution au marché, et l'avant-2026-10-18 n'en souffrait pas.
 * Voir docs/protective-order-price.md.
 */
const MARKET_TRIGGER_LIMIT_FACTOR = { sell: '0.9', buy: '1.1' } as const;

/**
 * Les seuls ordres ouverts que `placeBatchProtectiveOrders` considère comme des protections
 * existantes, à déplacer ou à annuler — par leur `orderType` **exact**.
 *
 * Le rangement se faisait sur des morceaux du nom, avec un repli : tout déclencheur reduce-only
 * qui n'était pas un take-profit devenait un stop. Le trailing stop natif d'Hyperliquid (ajouté
 * le 2026-09-21) se lit `"Trailing Stop Market"`, `isTrigger: true`, `reduceOnly: true` quand il
 * protège une position (mesuré le 2026-11-16 sur ETH : `nest-trading-bot/docs/hyperliquid/live-check.md`,
 * « Le trailing stop natif »). Il devenait donc un stop existant, que le diff **modifiait** en stop
 * ordinaire par `batchModify` ou **annulait** comme surplus. Un type absent de cette table n'est
 * plus jamais touché : il est journalisé, et laissé à qui l'a posé.
 */
const PROTECTIVE_KIND_BY_ORDER_TYPE: ReadonlyMap<string, HLProtectiveKind> =
  new Map([
    ['Stop Market', 'sl'],
    ['Stop Limit', 'sl'],
    ['Take Profit Market', 'tp'],
    ['Take Profit Limit', 'tp'],
  ]);

@Injectable()
export class SmartOrderService {
  private readonly logger = new Logger(SmartOrderService.name);

  constructor(
    private readonly privateInfoService: HyperliquidApiPrivateInfoService,
    private readonly publicInfoService: HyperliquidApiPublicInfoService,
    private readonly tradeService: HyperliquidApiTradeService,
    private readonly decimalUtils: DecimalUtilsService,
    private readonly priceMath: PriceMathService,
    private readonly assetRegistry: AssetRegistryService,
    private readonly valueFormatter: ValueFormatterService,
    private readonly collateralService: HyperliquidCollateralService,
  ) {}

  /**
   * Le prix limite d'un ordre au marché, et **d'où il vient**, pour le journal : `limitPx 82.46` seul ne disait pas que
   * c'était le mark plus un tick, posé pour rester maker pendant que le prix baissait (sortie du 2026-12-15).
   */
  private prepareOrderPrice(
    market: HLPerpMarketExtended,
    isBuy: boolean,
    tif: HLTif,
    params: { slippageTolerance?: number } = {},
  ): { price: DecimalString; source: string } {
    if (!market.markPrice) {
      throw new HyperliquidGatewayException(
        'INVALID_MARKET_DATA',
        `Missing mark price for asset ${market.name} during price preparation.`,
      );
    }

    const markPrice = market.markPrice;

    const { below, above } = this.priceMath.getOneTickAroundPrice(
      markPrice,
      market.szDecimals,
    );

    let price: DecimalString;
    let source: string;

    if (tif === 'Alo') {
      // MODE PASSIF : On s'écarte du marché pour s'assurer d'être Maker
      price = isBuy ? below : above;
      source = `one tick ${isBuy ? 'below' : 'above'} the mark ${markPrice}, to rest as maker`;
    } else if (tif === 'Ioc') {
      // MODE AGRESSIF (Protection Slippage) : On accepte de payer un peu plus cher
      // pour mordre dans le carnet (Taker) tout en fixant une limite stricte.
      const slippagePercent = params.slippageTolerance ?? 0.002;
      const markNum = Number(market.markPrice);

      // Si Buy : on est prêt à payer jusqu'à +0.2% au-dessus du markPrice
      // Si Sell : on accepte de vendre jusqu'à -0.2% en dessous du markPrice
      const rawLimitPrice = isBuy
        ? markNum * (1 + slippagePercent)
        : markNum * (1 - slippagePercent);

      const isPerp = this.assetRegistry.isPerp(market.name);

      // Règle (6 - szDecimals) et des 5 chiffres significatifs
      price = this.valueFormatter.formatPrice(
        rawLimitPrice,
        market.szDecimals,
        isPerp ? 'perp' : 'spot',
      );
      // Une borne, pas le prix obtenu : un IOC s'exécute au meilleur du carnet, jusqu'à elle.
      source = `the mark ${markPrice} ${isBuy ? '+' : '-'} ${slippagePercent * 100}%, the worst price accepted`;
    } else {
      price = market.markPrice;
      source = `the mark ${markPrice}`;
    }

    return { price, source };
  }

  async instantOrder(params: InstantOrderParams): Promise<HLOrderStatusData> {
    const {
      assetName,
      isBuy,
      size,
      tif = 'Alo',
      reduceOnly = false,
      isTestnet = false,
      // Les bornes et leurs raisons : `INSTANT_ORDER_LIMITS`. Le DTO refuse ce qui en sort ; un appel interne n'a pas
      // de DTO, d'où aussi la borne de la boucle plus bas.
      maxRetries = INSTANT_ORDER_LIMITS.maxRetries,
      delayMs = INSTANT_ORDER_LIMITS.defaultDelayMs,
    } = params;

    let attempt = 0;
    const attempts = Math.min(maxRetries, INSTANT_ORDER_LIMITS.maxRetries);

    while (attempt < attempts) {
      attempt++;

      const dex = this.assetRegistry.getDexForAsset(assetName);
      const assets = await this.publicInfoService.getPerpMarketsWithPrices(
        dex,
        isTestnet,
      );
      const market = assets.find((a) => a.name === assetName);
      if (!market || !market.markPrice) {
        throw new HyperliquidGatewayException(
          'INVALID_MARKET_DATA',
          `Invalid market data or mark price for ${assetName}`,
        );
      }

      const { price, source: priceSource } = this.prepareOrderPrice(
        market,
        isBuy,
        tif,
      );

      let sz: DecimalString;
      if (size.type === 'base') {
        sz = size.sz;
      } else if (size.type === 'quote') {
        sz = this.usdcToSize(size.usdc, price, market.szDecimals);
      } else {
        const quoteValue = await this.resolveQuoteFromPercent({
          percent: size.percent,
          asset: assetName,
          isTestnet,
        });
        sz = this.usdcToSize(quoteValue, price, market.szDecimals);
      }

      // Le minimum d'un ordre qui OUVRE. Un ordre de réduction n'est pas jugé ici : sous 10 $, Hyperliquid accepte celui
      // qui solde toute la position et refuse celui qui n'en ferme qu'un morceau, et ce service ne lit pas la position.
      // L'exchange tranche donc, sous le même code `ORDER_MIN_VALUE` (`mapOrderErrorToCode`). Mesuré : ETH 2026-10-20, BTC
      // 2026-11-12 (IOC et ALO), `xyz:BRENTOIL` 2026-12-12. Ce jour-là, ce contrôle refusait encore le reste d'une sortie
      // remplie en partie (0,1, soit 8,31 $) : position restée ouverte quatre minutes, retournement perdu.
      // TODO: Check if the minimum value is the same for all assets on Hyperliquid Perps
      if (
        !reduceOnly &&
        this.decimalUtils.lte(
          this.decimalUtils.multiply(sz, price, market.szDecimals),
          '10',
        )
      ) {
        throw new ConflictException({
          error: 'ORDER_MIN_VALUE',
          message: `Order must have minimum value of $10.`,
        });
      }

      const oParams: HLOrderDetails = {
        assetName,
        isBuy,
        sz,
        limitPx: price.toString(),
        reduceOnly,
        orderType: {
          limit: { tif },
        },
      };
      this.logger.log(
        `Place order: ${JSON.stringify(oParams)} (limitPx: ${priceSource})`,
      );
      const order = await this.tradeService.placeOrder({
        order: oParams,
        isTestnet,
      });

      const decision = this.shouldRetryOrder(this.requireOrderStatuses(order));
      if (decision.error) {
        throw new ConflictException({
          error: decision.error.code,
          message: decision.error.message,
        });
      } else if (!decision.retry) {
        // ordre accepté
        const poStatus = order.response.data.statuses[0];
        const oid = poStatus.resting?.oid || poStatus.filled?.oid;
        if (!oid) {
          throw new HyperliquidGatewayException(
            'EXCHANGE_MALFORMED_RESPONSE',
            'Instant order executed but OID (Order ID) is undefined in exchange response',
            HttpStatus.BAD_GATEWAY,
          );
        }

        const followedFrom = Date.now();
        const { finalStatus, raw, timedOut } =
          await this.waitForOrderFinalStatus(this.privateInfoService, {
            oid,
            isTestnet,
          });

        // Ni exécuté ni annulé au bout de l'attente, ou jamais lu : l'ordre est peut-être encore au carnet.
        if (raw === null || (timedOut && finalStatus === 'open')) {
          // La durée mesurée, pas celle prévue : l'attente finit par une dernière lecture, au-delà de ses 45 s.
          const waited = `${Math.round((Date.now() - followedFrom) / 1000)} s`;
          return this.cancelUnfinishedOrder({
            assetName,
            oid,
            isTestnet,
            why:
              raw === null
                ? `never read in ${waited}`
                : `still open after ${waited}`,
          });
        }

        if (finalStatus !== 'filled' && finalStatus !== 'triggered') {
          this.logger.log(`Order ${oid} failed with status ${finalStatus}`);
        }

        return raw;
      }

      await this.sleep(delayMs);
    }

    throw new ConflictException({
      error: 'INSTANT_ORDER_FAILED',
      message: 'Instant order failed after max retries',
    });
  }

  /**
   * Retire du carnet un ordre que l'attente n'a pas vu finir, et rend son état relu.
   *
   * Depuis le 2026-12-12, une annulation dont la réponse se perd n'interrompt plus ce chemin : la relecture tranche.
   *
   * **Un ordre encore lu `open` n'est jamais rendu**, annulation confirmée ou non : le bot en lirait le reste à remplir et
   * l'enverrait en IOC. Sans annulation confirmée, l'ordre est peut-être au carnet. Avec, il n'y est plus, mais la lecture
   * est **en retard**, et sa quantité remplie avec elle : une entrée remplie en partie repartirait de sa taille entière.
   * Les deux retards sont mesurés (`nest-trading-bot/docs/hyperliquid/live-check.md`) : `open` juste après une annulation
   * acceptée (S8, 2026-11-19), et 0 rempli au moins dix secondes après une exécution de 0,15 (S9, 2026-12-12). On relit
   * donc (`READS_AFTER_CANCEL`), puis on répond `UNKNOWN_ORDER_STATE` plutôt que de deviner une quantité.
   *
   * Un refus de débit remonte tel quel (429) : plus aucun appel ne part, et l'ordre reste peut-être au carnet. C'est écrit
   * dans le journal, avec son `oid`.
   */
  private async cancelUnfinishedOrder(params: {
    assetName: string;
    oid: HLOid;
    isTestnet: boolean;
    /** Pourquoi on l'annule, avec la durée du suivi : `still open after 48 s`. */
    why: string;
  }): Promise<HLOrderStatusData> {
    const { assetName, oid, isTestnet, why } = params;

    const assetId = this.assetRegistry.getAssetId(assetName);
    if (assetId === undefined) {
      throw new HyperliquidGatewayException(
        'REGISTRY_ASSET_NOT_FOUND',
        `Cannot cancel order: asset ${assetName} was not found in the asset registry.`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    let cancelConfirmed = false;
    try {
      const cancelResult = await this.tradeService.cancelOrder(
        [{ asset: assetId, oid }],
        isTestnet,
      );

      const cancelStatuses = cancelResult?.response?.data?.statuses ?? [];
      cancelConfirmed = cancelStatuses.some((s) => s === 'success');
      const cancelErrors = cancelStatuses
        .filter((s) => typeof s === 'object' && 'error' in s)
        .map((s) => s.error);

      if (cancelConfirmed) {
        this.logger.log(`Order ${oid} canceled: ${why}`);
      } else {
        this.logger.warn(
          `Order ${oid} (${why}) cancel not confirmed: ${cancelErrors.join(' | ') || JSON.stringify(cancelResult)}`,
        );
      }
    } catch (error: unknown) {
      if (isRateLimitRefusal(error)) {
        this.logger.error(
          `[CRITICAL] Order ${oid} may still be on the book: its cancel was refused by a rate limit, and nothing more is sent.`,
        );
        throw error;
      }
      this.logger.warn(
        `Order ${oid} cancel got no clear answer: ${describeError(error)}`,
      );
    }

    const order = await this.readAfterCancel(oid, isTestnet);
    if (order && order.status !== 'open') return order;

    const cancel = `cancel ${cancelConfirmed ? 'confirmed' : 'not confirmed'}`;
    const reason = !order
      ? `it cannot be read after its cancel (${cancel})`
      : cancelConfirmed
        ? 'its cancel is confirmed, but it still reads as open: what it filled cannot be trusted'
        : 'it is maybe still on the book, its cancel was not confirmed';
    this.logger.error(`[CRITICAL] Order ${oid} state is UNKNOWN: ${reason}.`);
    throw new HyperliquidGatewayException(
      'UNKNOWN_ORDER_STATE',
      `CRITICAL: Order ${oid} timed out and its state is unknown: ${reason}. Halting bot to prevent ghost positions.`,
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }

  /**
   * L'état d'un ordre dont l'annulation vient d'être demandée : le premier qui n'est plus `open`, sinon le dernier lu,
   * `null` si aucune lecture n'a abouti. Borné (`READS_AFTER_CANCEL`), et un refus de débit arrête tout de suite.
   */
  private async readAfterCancel(
    oid: HLOid,
    isTestnet: boolean,
  ): Promise<HLOrderStatusData | null> {
    let last: HLOrderStatusData | null = null;

    for (let read = 1; read <= READS_AFTER_CANCEL.max; read++) {
      if (read > 1) await this.sleep(READS_AFTER_CANCEL.intervalMs);

      let order: HLOrderStatusData | undefined;
      try {
        order = (await this.privateInfoService.getOrderStatus(oid, isTestnet))
          ?.order;
      } catch (error: unknown) {
        this.logger.warn(
          `Order ${oid} could not be read after its cancel: ${describeError(error)}`,
        );
        if (isRateLimitRefusal(error)) return last;
        continue;
      }

      this.logger.log(
        `Order ${oid} after its cancel: ${order ? `${order.status} (left: ${order.order?.sz} / ${order.order?.origSz})` : 'unknown to the exchange'}`,
      );
      if (order) last = order;
      if (order && order.status !== 'open') return order;
    }

    return last;
  }

  private usdcToSize(
    quoteUsdc: DecimalString,
    price: DecimalString,
    szDecimals: number,
  ): string {
    return this.decimalUtils.divide(quoteUsdc, price, szDecimals, 'quote size');
  }

  async resolveQuoteFromPercent(params: {
    percent: DecimalString;
    asset: string;
    isTestnet?: boolean;
  }): Promise<DecimalString> {
    const { percent, asset } = params;

    const pctValue = this.decimalUtils.parse(percent);
    if (pctValue <= 0 || pctValue > 1) {
      throw new BadRequestException({
        error: 'INVALID_ORDER_PARAMS',
        message: `percent must be between 0 and 1, got ${percent}`,
      });
    }

    const balanceInfo =
      await this.collateralService.getCollateralBalance(asset);

    // Ne pas savoir dans quoi un marché se règle n'est pas un manque de fonds :
    // approvisionner le compte n'y changerait rien. Les deux cas portaient le
    // même message tant que le collatéral introuvable rendait `'0'`.
    if (balanceInfo.status === 'unknown-collateral') {
      throw new HyperliquidGatewayException(
        'UNKNOWN_COLLATERAL',
        `Cannot determine which asset "${asset}" settles in`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // Un mode non modélisé n'est pas non plus un manque de fonds : le capital
    // existe peut-être, c'est ce gateway qui ne sait pas le lire. Dimensionner
    // un ordre dessus reviendrait à inventer le nombre qu'on vient de refuser.
    if (balanceInfo.status === 'unsupported-mode') {
      throw new HyperliquidGatewayException(
        'UNSUPPORTED_ACCOUNT_MODE',
        `Cannot read collateral while the account is in ${balanceInfo.mode} mode`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // À partir d'ici il ne reste que `ok` et `no-balance-entry`, et les deux
    // portent un `collateral` : c'est ce qui permet de le nommer dans le
    // message d'erreur plutôt que d'y écrire « USDC » en dur.
    const accountValue =
      balanceInfo.status === 'ok' ? balanceInfo.total : undefined;

    if (
      accountValue === undefined ||
      !this.decimalUtils.isPositive(accountValue)
    ) {
      throw new HyperliquidGatewayException(
        'INSUFFICIENT_COLLATERAL',
        `No ${balanceInfo.collateral} collateral available on Hyperliquid account`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const usdcToUse = this.decimalUtils.multiply(
      accountValue,
      percent,
      6,
      `${balanceInfo.collateral} balance`,
    );

    if (!this.decimalUtils.isPositive(usdcToUse)) {
      throw new HyperliquidGatewayException(
        'COMPUTED_AMOUNT_ZERO',
        'Computed USDC amount for the order size is zero or negative',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    return this.decimalUtils.format(this.decimalUtils.parse(usdcToUse), 6);
  }

  private mapOrderErrorToCode(errorMsg?: string): string {
    const msg = (errorMsg || '').toLowerCase();

    if (msg.includes('minimum value')) return 'ORDER_MIN_VALUE';
    if (msg.includes('insufficient margin')) return 'INSUFFICIENT_MARGIN';

    if (msg.includes('post only') || msg.includes('post-only')) {
      return 'POST_ONLY_REJECTED';
    }
    if (msg.includes('ioc') || msg.includes('could not immediately match')) {
      return 'IOC_REJECTED';
    }
    if (msg.includes('trigger')) return 'BAD_TRIGGER_PRICE';

    return 'INSTANT_ORDER_FAILED';
  }

  /**
   * Les statuts d'un ordre posé par `instantOrder`, ou une erreur qui dit ce que la réponse veut dire.
   *
   * - **Un refus de l'action entière** (HTTP 200, `{ status: 'err', response: '<texte>' }`, mesuré le 2026-10-29 pour un
   *   agent expiré : rien n'avait été posé) → **422 `EXCHANGE_ACTION_REFUSED`** avec le texte. Avant, `response.data`
   *   levait un `TypeError` sur la chaîne : un 500, que le bot lit comme un ordre au sort inconnu, d'où l'abandon du
   *   passage de TOUTES les paires et l'alerte « peut-être exécuté », alors que l'exchange avait refusé en clair.
   * - **Un `ok` sans statut lisible** → **502 `EXCHANGE_UNEXPECTED_RESPONSE`**, avec la réponse brute. Avant, une liste
   *   vide faisait relancer l'ordre (« cas improbable, mais on retry ») : une écriture relancée sans réponse claire, ce
   *   que le contrat de ce gateway interdit (`docs/rate-limits.md`), puisque l'ordre a peut-être été posé.
   */
  private requireOrderStatuses(
    order: HLSuccessResponse<HLPlaceOrderResponse> | undefined,
  ): NonNullable<HLPlaceOrderResponse['data']['statuses']> {
    const reply = order as unknown as
      | { status?: unknown; response?: unknown }
      | null
      | undefined;
    const raw = JSON.stringify(order) ?? 'no answer';

    if (reply?.status === 'err') {
      const text =
        typeof reply.response === 'string' && reply.response
          ? reply.response
          : JSON.stringify(reply.response ?? null);
      throw new HyperliquidGatewayException(
        'EXCHANGE_ACTION_REFUSED',
        `Hyperliquid refused the order as a whole: ${text}`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const statuses = (
      reply?.response as { data?: { statuses?: unknown } } | undefined
    )?.data?.statuses;
    if (
      reply?.status !== 'ok' ||
      !Array.isArray(statuses) ||
      statuses.length === 0
    ) {
      throw new HyperliquidGatewayException(
        'EXCHANGE_UNEXPECTED_RESPONSE',
        `Unexpected Hyperliquid answer to an instant order: ${raw}. The order may have been placed: read the open orders before anything else.`,
        HttpStatus.BAD_GATEWAY,
      );
    }

    return statuses as NonNullable<HLPlaceOrderResponse['data']['statuses']>;
  }

  private shouldRetryOrder(
    statuses: NonNullable<HLPlaceOrderResponse['data']['statuses']>,
  ): {
    retry: boolean;
    error?: { code: string; message: string };
  } {
    for (const s of statuses) {
      this.logger.log(`Open order status: ${JSON.stringify(s)}`);
      if ('error' in s) {
        const code = this.mapOrderErrorToCode(s.error);
        const retryable = ['POST_ONLY_REJECTED', 'IOC_REJECTED'].includes(code);
        return retryable
          ? { retry: true }
          : {
              retry: false,
              error: { code, message: s.error || 'Unknown error' },
            };
      }

      if ('resting' in s || 'filled' in s) {
        return { retry: false }; // ordre bien passé
      }
    }

    // Ni erreur, ni ordre posé, ni ordre exécuté. Avant : relancé. Même raison que dans `requireOrderStatuses` : sans
    // réponse claire, l'ordre a peut-être été posé, et une seconde pose le doublerait.
    throw new HyperliquidGatewayException(
      'EXCHANGE_UNEXPECTED_RESPONSE',
      `Unexpected Hyperliquid order statuses for an instant order: ${JSON.stringify(statuses)}. The order may have been placed: read the open orders before anything else.`,
      HttpStatus.BAD_GATEWAY,
    );
  }

  /**
   * Suit un ordre posé jusqu'à ce qu'il finisse, `timeoutMs` au plus.
   *
   * **Une lecture ratée ne met pas fin au suivi** (depuis le 2026-12-12) : elle se journalise, et la suivante se fait un
   * intervalle plus tard. Avant, une seule coupure réseau levait ici — l'ordre, posé, n'était alors **ni suivi ni annulé**,
   * et restait au carnet. Freqtrade relit de même un ordre sans relancer son envoi (`Exchange.fetch_order`,
   * `@retrier(retries=5)` ; `create_order` n'en a pas). Rien n'est ajouté au rythme des lectures ni à leur durée.
   *
   * **Un refus de débit arrête les lectures**, sans relance (`docs/rate-limits.md`) : l'appelant passe à l'annulation, que
   * le plafond local laisse partir et qu'une pause globale refuse sans toucher le réseau.
   *
   * `raw` est le dernier état lu, `null` si aucune lecture n'a abouti : l'ordre est alors d'état inconnu, jamais « fini ».
   */
  async waitForOrderFinalStatus(
    infoService: {
      getOrderStatus: (
        oid: HLOid,
        isTestnet?: boolean,
      ) => Promise<HLOrderStatusResponse>;
    },
    options: WaitOrderStatusOptions,
  ): Promise<{
    finalStatus: string;
    raw: HLOrderStatusData | null;
    timedOut: boolean;
    partialFilled: boolean;
    filledQuantity: number;
    remainingQuantity: number;
  }> {
    const {
      oid,
      isTestnet,
      timeoutMs = 45_000,
      pollIntervalMs = 7_500,
    } = options;

    const start = Date.now();
    let lastRead: HLOrderStatusData | null = null;
    let rateLimited = false;

    const read = async (): Promise<HLOrderStatusData | null> => {
      try {
        const status = await infoService.getOrderStatus(oid, isTestnet);
        if (!status?.order || status.status === 'unknownOid') return null;
        lastRead = status.order;
        return status.order;
      } catch (error: unknown) {
        rateLimited = isRateLimitRefusal(error);
        this.logger.warn(
          `Order ${oid} status could not be read: ${describeError(error)}. ` +
            (rateLimited
              ? 'Rate limited: no further read.'
              : 'Read again later, or canceled once the wait is over.'),
        );
        return null;
      }
    };

    const outcome = (order: HLOrderStatusData | null, timedOut: boolean) => {
      const orig = Number(order?.order?.origSz || 0);
      const rem = Number(order?.order?.sz || 0);
      const filled = orig - rem;
      return {
        finalStatus: order?.status ?? 'unknownOid',
        raw: order,
        timedOut,
        partialFilled: filled > 0 && rem > 0,
        filledQuantity: filled,
        remainingQuantity: rem,
      };
    };

    while (!rateLimited && Date.now() - start < timeoutMs) {
      const order = await read();

      if (order) {
        const result = outcome(order, false);
        const s: string = order.status;
        this.logger.log(
          `Order ${oid} status: ${s} (filled: ${result.filledQuantity} / ${Number(order.order?.origSz || 0)})`,
        );

        if (s === 'filled' || s === 'triggered') {
          return {
            ...result,
            partialFilled: false,
            filledQuantity: Number(order.order?.origSz || 0),
            remainingQuantity: 0,
          };
        }

        if (
          s.endsWith('Canceled') ||
          s.endsWith('Rejected') ||
          s === 'canceled' ||
          s === 'rejected'
        ) {
          return result;
        }
      }

      // Ouvert, ou pas lu : on attend avant de relire. Un refus de débit sort tout de suite.
      if (!rateLimited) await this.sleep(pollIntervalMs);
    }

    if (!rateLimited) await read();
    return outcome(lastRead, true);
  }

  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /* ************************************************************* */

  async placeProtectiveOrder(params: HLOrderDetails, isTestnet = false) {
    this.logger.log(`Place protective order: ${JSON.stringify(params)}`);

    const response = await this.tradeService.placeOrder({
      order: params,
      isTestnet,
    });

    const statuses = response.response.data.statuses;
    if (!statuses || statuses.length === 0) {
      throw new HyperliquidGatewayException(
        'EXCHANGE_EMPTY_RESPONSE',
        'No order status returned from Hyperliquid API',
        HttpStatus.BAD_GATEWAY,
      );
    }

    const status = statuses[0];

    if ('error' in status) {
      const code = this.mapOrderErrorToCode(status.error);
      throw new HyperliquidGatewayException(
        `EXCHANGE_ERROR_${code.toUpperCase()}`,
        `Hyperliquid execution error: ${status.error}`,
        HttpStatus.BAD_GATEWAY,
      );
    }

    // ordre placé avec succès (resting ou filled)
    return response;
  }

  /* ************************************************************* */

  /**
   * Un TP/SL « de position » : sans taille, un déclencheur AU MARCHÉ, reduce-only, dans le groupe `positionTpsl` (voir
   * `utils/position-level-order.ts` et `docs/position-level-orders.md`). Il n'a de commun avec `placeProtectiveOrder`
   * que la lecture du statut : cette famille n'a pas de `sz` à formater, donc pas de zéro à tolérer.
   *
   * `params.isBuy` est le côté de l'ORDRE, donc de la clôture, comme pour `toHLOrderDetails`.
   */
  async placePositionProtectiveOrder(
    params: PositionProtectiveParams,
    isTestnet = false,
  ) {
    this.logger.log(
      `Place position-level ${params.kind}: ${JSON.stringify(params)}`,
    );

    const response = await this.tradeService.placePositionLevelOrder({
      order: this.toPositionLevelOrder(params),
      isTestnet,
    });

    return this.requireAcceptedOrder(response);
  }

  /**
   * Modifie un ordre de position existant. Mesuré le 2026-10-27 : l'exchange le REMPLACE (l'ancien est annulé, un nouveau
   * est créé à la même milliseconde) et l'oid CHANGE ; la réponse ne le donne pas, il se relit dans les ordres ouverts.
   */
  async modifyPositionProtectiveOrder(
    oid: HLOid,
    params: PositionProtectiveParams,
    isTestnet = false,
  ) {
    this.logger.log(
      `Modify position-level ${params.kind} ${oid}: ${JSON.stringify(params)}`,
    );

    const response = await this.tradeService.modifyPositionLevelOrder(
      oid,
      this.toPositionLevelOrder(params),
      isTestnet,
    );

    return this.requireAcceptedOrder(response);
  }

  private toPositionLevelOrder(
    params: PositionProtectiveParams,
  ): PositionLevelOrder {
    return {
      assetName: params.assetName,
      isBuy: params.isBuy,
      limitPx: this.marketTriggerLimitPx(params),
      triggerPx: params.price,
      tpsl: params.kind,
    };
  }

  /**
   * Lit la réponse d'une écriture de TP/SL de position. Ce n'est PAS la lecture de `placeProtectiveOrder` : le statut d'un
   * ordre de position n'a pas la forme d'un ordre ordinaire.
   *
   * **Mesuré le 2026-10-27**, sur le premier stop de position créé par ce gateway (oid 587180894330) : le statut est la
   * CHAÎNE `"waitingForTrigger"`, **sans oid**, et non un objet `resting` / `filled`. Le premier jet lisait
   * `'error' in status` : un `TypeError` sur une chaîne, donc un 500 alors que l'exchange avait posé l'ordre — le pire des
   * échecs, celui qui ne dit pas si l'ordre existe. Conséquence à retenir : on ne retrouve l'oid d'un ordre de position
   * qu'en lisant les ordres ouverts, jamais dans la réponse de sa création.
   *
   * Règle : chaque forme reconnue est acceptée pour une raison écrite ; toute autre échoue AVEC la réponse brute dans le
   * message et la mention que l'ordre a pu être posé. La réponse brute est aussi journalisée, succès compris : tant que
   * cette famille est en cours de mesure, le journal est une pièce du dossier.
   */
  private requireAcceptedOrder(
    response: Awaited<
      ReturnType<HyperliquidApiTradeService['placePositionLevelOrder']>
    >,
  ) {
    const raw = JSON.stringify(response);
    this.logger.log(`Position-level order answer: ${raw}`);

    // Lu sans se fier au type partagé : il décrit des statuts-objets, et c'est précisément ce qui a été démenti.
    const envelope = (
      response as unknown as {
        response?: { type?: string; data?: { statuses?: unknown[] } };
      }
    ).response;
    const statuses = envelope?.data?.statuses;

    if (statuses === undefined) {
      // L'accusé générique de l'exchange (`updateLeverage` répond ainsi). MESURÉ le 2026-10-27 comme la réponse à la
      // modification d'un stop de position : `{"status":"ok","response":{"type":"default"}}`, sans statut ni oid.
      if (envelope?.type === 'default') return response;
      throw this.unexpectedPositionLevelAnswer(raw);
    }
    if (statuses.length === 0) {
      throw new HyperliquidGatewayException(
        'EXCHANGE_EMPTY_RESPONSE',
        'No order status returned from Hyperliquid API',
        HttpStatus.BAD_GATEWAY,
      );
    }

    const status = statuses[0];

    if (status === 'waitingForTrigger') return response;

    if (typeof status === 'object' && status !== null) {
      if ('error' in status) {
        const message = String(status.error);
        const code = this.mapOrderErrorToCode(message);
        throw new HyperliquidGatewayException(
          `EXCHANGE_ERROR_${code.toUpperCase()}`,
          `Hyperliquid execution error: ${message}`,
          HttpStatus.BAD_GATEWAY,
        );
      }
      // `resting` ou `filled`, la forme des ordres ordinaires.
      return response;
    }

    throw this.unexpectedPositionLevelAnswer(raw);
  }

  private unexpectedPositionLevelAnswer(raw: string) {
    return new HyperliquidGatewayException(
      'EXCHANGE_UNEXPECTED_RESPONSE',
      `Unexpected Hyperliquid answer for a position-level order: ${raw}. The order may have been placed: read the open orders before anything else.`,
      HttpStatus.BAD_GATEWAY,
    );
  }

  /**
   * Transforme les paramètres d'un ProtectiveOrder en HLOrderDetails
   * pour Hyperliquid.
   *
   * Cette méthode est utilisée pour créer un ordre **protective** (Take Profit ou Stop Loss)
   * à partir des paramètres fournis, avec `reduceOnly` forcé à true.
   *
   * `params.isBuy` est le côté de l'ORDRE, donc de la clôture : un stop qui ferme un long est
   * une vente (`isBuy: false`). C'est ce que le bot envoie, et c'est de lui que dépend le sens
   * du prix limite.
   *
   * Au marché (le défaut), `p` est la borne que l'exchange recalcule et applique : voir
   * `MARKET_TRIGGER_LIMIT_FACTOR` — il ignore celui qu'on lui envoie. Un déclencheur **limite**
   * (`isMarket: false`) garde `p = triggerPx` : l'appelant ne donne qu'un prix, et en choisir un
   * autre à sa place serait décider d'un ordre qu'il a voulu précis — le gateway est une
   * passerelle, il ne refuse pas ce que l'exchange accepte. ⚠️ Ici `p` est le prix de l'ordre posé
   * au déclenchement, donc un vrai plancher, et un limite égal au déclencheur est **le cas mesuré
   * qui reste au carnet** : un Stop Limit ETH est resté 826 secondes sans s'exécuter, la
   * position ouverte et sans protection (2026-10-18). Ce cas est donc **signalé**, en
   * avertissement de journal à chaque construction ; aucun appelant connu ne l'utilise.
   */
  public toHLOrderDetails(params: ProtectiveOrderParams): HLOrderDetails {
    const isMarket = params.isMarket ?? true;

    if (!isMarket) {
      this.logger.warn(
        `[${params.assetName}] ${params.kind.toUpperCase()} as a LIMIT trigger (isMarket: false): ` +
          `p = triggerPx = ${params.price}, a limit equal to the trigger. Measured on 2026-10-18: ` +
          `such a stop can trigger and then rest on the book unfilled (826 s on an ETH Stop Limit), ` +
          `the position open and unprotected. See docs/protective-order-price.md.`,
      );
    }

    return {
      assetName: params.assetName,
      isBuy: params.isBuy,
      sz: params.sz,
      limitPx: isMarket ? this.marketTriggerLimitPx(params) : params.price,
      reduceOnly: true, // forcé pour SL / TP
      orderType: {
        trigger: {
          isMarket,
          triggerPx: params.price,
          tpsl: params.kind,
        },
      },
    };
  }

  /**
   * La borne de l'exchange pour un déclencheur au marché : le déclencheur écarté de 10 %, arrondi
   * comme lui (voir `MARKET_TRIGGER_LIMIT_FACTOR`) à la grille de prix. Un actif inconnu
   * **échoue** : se rabattre sur des décimales par défaut ferait poser un prix que l'exchange
   * refuse ou tronque, sur un ordre dont la seule fonction est de protéger.
   */
  private marketTriggerLimitPx(
    params: Pick<ProtectiveOrderParams, 'assetName' | 'isBuy' | 'price'>,
  ): string {
    const szDecimals = this.requireSzDecimals(params.assetName);

    const factor = params.isBuy
      ? MARKET_TRIGGER_LIMIT_FACTOR.buy
      : MARKET_TRIGGER_LIMIT_FACTOR.sell;
    // Arithmétique exacte : un flottant peut placer le dernier chiffre un tick de travers.
    const bound = this.decimalUtils.multiply(params.price, factor, 8, 'price');

    const marketType = this.assetRegistry.isPerp(params.assetName)
      ? 'perp'
      : 'spot';
    const decimals = this.valueFormatter.priceDecimals(
      bound,
      szDecimals,
      marketType,
    );

    // Tronqué ; une vente est ensuite relevée d'un tick.
    const truncated = roundDecimal(bound, decimals, 'truncate');
    const rounded = params.isBuy
      ? truncated
      : this.addOneTick(truncated, decimals);

    return this.valueFormatter.formatPrice(rounded, szDecimals, marketType);
  }

  /**
   * La grille de taille d'un actif, ou une **erreur**. Jamais un défaut : formater sur 6 décimales un actif
   * dont la grille est 2 pose un prix ou une taille que l'exchange refuse ou que le gateway tronque
   * autrement que le demandeur ne le croit. Deux endroits la remplaçaient en silence par 6
   * (`normalizeModifyInput`, `canonicalOrRaw`) alors que `marketTriggerLimitPx` refusait déjà.
   */
  private requireSzDecimals(assetName: string): number {
    const szDecimals = this.assetRegistry.getSzDecimals(assetName);
    if (szDecimals === undefined) {
      throw new HyperliquidGatewayException(
        'UNKNOWN_ASSET',
        `Unknown szDecimals for: ${assetName}`,
      );
    }
    return szDecimals;
  }

  /** Un tick de plus : une unité du dernier chiffre permis, `decimals` décimales. */
  private addOneTick(value: string, decimals: number): string {
    const [int, frac = ''] = value.split('.');
    const units = BigInt(int + frac.padEnd(decimals, '0')) + 1n;
    const digits = units.toString().padStart(decimals + 1, '0');
    const whole = digits.slice(0, digits.length - decimals);
    const fraction = decimals > 0 ? digits.slice(digits.length - decimals) : '';

    return fraction ? `${whole}.${fraction}` : whole;
  }

  private sortProtectiveOrders<T extends { price: string }>(
    orders: readonly T[],
    kind: HLProtectiveKind,
    isBuy: boolean,
  ): T[] {
    return [...orders].sort((a, b) => {
      const pa = Number(a.price);
      const pb = Number(b.price);

      if (kind === 'tp') {
        return isBuy ? pa - pb : pb - pa;
      }

      return isBuy ? pb - pa : pa - pb;
    });
  }

  private diffProtectiveOrders(
    assetName: string,
    isBuy: boolean,
    kind: HLProtectiveKind,
    existing: ExistingProtectiveOrder[],
    desired: NormalizedProtectiveOrder[],
  ) {
    const modifies: HLModifyInput[] = [];
    const cancels: HLOid[] = [];
    const creates: NormalizedProtectiveOrder[] = [];

    const sortedExisting = this.sortProtectiveOrders(existing, kind, isBuy);
    const sortedDesired = this.sortProtectiveOrders(desired, kind, isBuy);

    const updateCount = Math.min(sortedExisting.length, sortedDesired.length);

    // 1️⃣ UPDATE → les plus proches
    for (let i = 0; i < updateCount; i++) {
      const cur = sortedExisting[i];
      const next = sortedDesired[i];

      modifies.push({
        oid: cur.oid,
        order: this.toHLOrderDetails({
          assetName,
          isBuy,
          sz: next.sz,
          price: next.price,
          isMarket: next.isMarket,
          kind,
        }),
      });
    }

    // 2️⃣ CANCEL → existants trop éloignés
    for (let i = updateCount; i < sortedExisting.length; i++) {
      cancels.push(sortedExisting[i].oid);
    }

    // 3️⃣ CREATE → souhaités manquants (les plus éloignés)
    for (let i = updateCount; i < sortedDesired.length; i++) {
      creates.push(sortedDesired[i]);
    }

    return { modifies, cancels, creates };
  }

  private normalizeModifyInput(
    m: HLModifyInput,
  ): NormalizedProtectiveOrder | null {
    const ot = m.order.orderType;

    const isTrigger = 'trigger' in ot;
    if (!isTrigger) {
      return null;
    }

    const szDecimals = this.requireSzDecimals(m.order.assetName);
    const isPerp = this.assetRegistry.isPerp(m.order.assetName);

    return {
      kind: ot.trigger.tpsl,
      price: this.valueFormatter.formatPrice(
        ot.trigger.triggerPx,
        szDecimals,
        isPerp ? 'perp' : 'spot',
      ),
      sz: this.valueFormatter.formatSize(m.order.sz, szDecimals),
      isMarket: ot.trigger.isMarket,
    };
  }

  /**
   * Réécrit une valeur rendue par Hyperliquid dans la forme canonique que la
   * demande prendra, pour que les deux se comparent sur la **valeur** et non
   * sur l'écriture.
   *
   * Un ordre qu'Hyperliquid détient est valide par construction, donc ce
   * formatage est un point fixe : il ne peut rien perdre. S'il échoue malgré
   * tout, c'est que nos règles divergent des siennes — on garde alors la valeur
   * brute, ce qui fait simplement conclure « changé » et renvoyer une
   * modification, et on le dit plutôt que de le taire.
   */
  private canonicalOrRaw(
    value: string,
    assetName: string,
    field: 'price' | 'size',
  ): string {
    const szDecimals = this.assetRegistry.getSzDecimals(assetName);
    if (szDecimals === undefined) {
      // Pas de grille devinée : formater sur 6 décimales aurait écrit l'ordre de l'exchange autrement qu'il
      // ne l'est, donc jugé « changé » à chaque appel et modifié à chaque passage. Comparé tel quel, et dit.
      this.logger.warn(
        `[${assetName}] szDecimals unknown to the registry: existing protective ${field} ${value} is compared raw.`,
      );
      return value;
    }
    const isPerp = this.assetRegistry.isPerp(assetName);

    try {
      return field === 'price'
        ? this.valueFormatter.formatPrice(
            value,
            szDecimals,
            isPerp ? 'perp' : 'spot',
          )
        : this.valueFormatter.formatSize(value, szDecimals);
    } catch (error) {
      this.logger.warn(
        `[${assetName}] Existing protective ${field} ${value} does not survive our own formatting ` +
          `(szDecimals ${szDecimals}): ${(error as Error).message}. Comparing it raw.`,
      );

      return value;
    }
  }

  /**
   * Compare deux protections déjà réécrites dans la même forme canonique — voir
   * `canonicalOrRaw`. Avant le 2026-09-23, la demande passait par `formatPrice`
   * (« 1103 ») quand l'existant gardait l'écriture d'Hyperliquid (« 1103.0 ») :
   * un prix entier était jugé changé, et l'ordre modifié à chaque appel avec un
   * nouvel oid. Constaté le 2026-09-22 sur un take-profit à 1 103 lors du test
   * en conditions réelles du bot ; un stop à 1 068,1, écrit pareil des deux
   * côtés, était laissé tel quel.
   */
  private isSameProtectiveOrder(
    a: NormalizedProtectiveOrder,
    b: NormalizedProtectiveOrder,
  ): boolean {
    return (
      a.kind === b.kind &&
      a.price === b.price &&
      a.sz === b.sz &&
      Boolean(a.isMarket) === Boolean(b.isMarket)
    );
  }

  /**
   * Ce qu'on fait d'une modification que l'exchange a refusée DANS un lot (`statuses[i].error`), d'après le statut de
   * l'ordre visé, lu, et non supposé.
   *
   * Avant le 2026-11-09, le repli supposait l'ordre intact : il l'annulait, puis le recréait. Mesuré ce jour-là sur le
   * mainnet (`docs/sources.md`, « Le `modify` refusé dans un lot ») : dans les deux cas observés, l'oid visé était DÉJÀ mort
   * après la réponse. Un ordre mort reste mort (« Cannot modify canceled or filled order »), et un ordre vivant refusé est
   * annulé par son refus (« Error placing new order during modify »). L'annulation du repli visait donc un ordre qui
   * n'existait plus. Le 2026-11-12, l'autre cas s'est montré, sur un déclencheur : « Attempted to modify to invalid new
   * order » est refusé AVANT toute annulation, et le stop est resté ouvert (`docs/sources.md`, « Deux sortes de refus de
   * `modify` »). Les deux existent donc : c'est pourquoi le statut se lit, au lieu d'une supposition dans un sens ou dans
   * l'autre. ⚠️ Un refus « Error placing new order » sur un déclencheur reste non mesuré.
   *
   * - `open` : le repli d'avant, annuler puis recréer ;
   * - exécuté (`filled`, `triggered`) : ne PAS recréer. La protection a joué, la position a changé, et le plan calculé
   *   avant n'est plus le bon (le cas réaliste : un take-profit exécuté entre la lecture du carnet et le lot). Le bot
   *   recalcule au passage suivant ;
   * - mort sans avoir été exécuté (`canceled` et les autres) : recréer, sans annuler ;
   * - illisible : n'écrire rien. Recréer pourrait doubler un ordre encore en place, annuler pourrait retirer le seul stop.
   *
   * Tout ce qui ne sera pas en place à la fin s'ajoute à `incomplete`, levé en fin de plan. Coût : un `orderStatus`
   * (poids 2) par modification refusée, ce qui reste rare.
   */
  private async planAfterRefusedModify(
    modify: HLModifyInput,
    error: string,
    diff: { cancels: HLOid[]; creates: NormalizedProtectiveOrder[] },
    label: 'TP' | 'SL',
    incomplete: string[],
    isTestnet: boolean,
  ): Promise<void> {
    const name = `${label} ${modify.oid}`;

    let read: HLOrderStatusResponse | null;
    try {
      read = await this.privateInfoService.getOrderStatus(
        modify.oid,
        isTestnet,
      );
    } catch (readError) {
      const reason =
        readError instanceof Error ? readError.message : String(readError);
      this.logger.error(
        `Could not read the status of ${name} after its refused modification: ${reason}`,
      );
      read = null;
    }

    // `unknownOid`, une réponse sans `order` ou un statut absent : rien ne dit où en est l'ordre.
    const state = read?.status === 'order' ? read.order?.status : undefined;
    if (state === undefined) {
      incomplete.push(
        `${name}: its modification was refused (${error}) and its status could not be read (${JSON.stringify(read) ?? 'no answer'}), ` +
          'so it was neither cancelled nor recreated',
      );
      return;
    }

    if (state === 'filled' || state === 'triggered') {
      incomplete.push(
        `${name}: its modification was refused (${error}) because it was already ${state}; ` +
          'it was not recreated, and the plan was computed before that',
      );
      return;
    }

    const recreate = this.normalizeModifyInput(modify);
    if (recreate === null) {
      incomplete.push(
        `${name}: its modification was refused (${error}) and it could not be rebuilt for a recreation (it is ${state})`,
      );
      return;
    }

    if (state === 'open') diff.cancels.push(modify.oid);
    diff.creates.push(recreate);
    this.logger.warn(
      `${name} is ${state} after its refused modification: ` +
        (state === 'open'
          ? 'cancelled, then recreated'
          : 'recreated, with nothing to cancel'),
    );
  }

  private filterUnchangedOrders(params: {
    modList: HLModifyInput[];
    existing: ExistingProtectiveOrder[];
    assetName: string;
  }): HLModifyInput[] {
    const { modList, existing } = params;

    return modList.filter((m) => {
      const normalized = this.normalizeModifyInput(m);

      // Pas un TP/SL → on conserve
      if (!normalized) {
        return true;
      }

      const exists = existing.some((e) =>
        this.isSameProtectiveOrder(normalized, e),
      );

      if (exists) {
        this.logger.log(
          `[Skip Update] ${m.order.assetName} ${m.oid} ${normalized.kind.toUpperCase()} ` +
            `price=${normalized.price} size=${normalized.sz} market=${normalized.isMarket}`,
        );
      }

      return !exists;
    });
  }

  /**
   * Place / update / cancel TP & SL orders so that on-chain state
   * matches the desired BatchProtectiveOrders input.
   */
  async placeBatchProtectiveOrders(
    params: BatchProtectiveOrders,
    isTestnet = false,
  ) {
    const { assetName, isBuy } = params;

    const assetId = this.assetRegistry.getAssetId(assetName);
    if (assetId === undefined) {
      throw new HyperliquidGatewayException(
        'UNKNOWN_ASSET',
        `Unknown asset: ${assetName}`,
      );
    }

    // injecte le kind pour TP et SL
    const pTPs: NormalizedProtectiveOrder[] = (params.tp ?? []).map((item) => ({
      ...item,
      kind: 'tp' as const,
    }));

    const pSLs: NormalizedProtectiveOrder[] = (params.sl ?? []).map((item) => ({
      ...item,
      kind: 'sl' as const,
    }));

    const result: SmartOrderResponse = {
      tp: { cancelled: [], created: [], updated: [] },
      sl: { cancelled: [], created: [], updated: [] },
    };

    const dex = this.assetRegistry.getDexForAsset(assetName);

    // 1️⃣ Fetch existing protective orders
    const openOrders = await this.privateInfoService.getFrontendOpenOrders(
      dex,
      isTestnet,
    );

    const triggers = openOrders
      .filter((o) => o.coin === assetName)
      .filter((o) => o.reduceOnly && o.isTrigger);

    // Un déclencheur reduce-only d'un type inconnu n'est ni modifié ni annulé, mais il se dit : il
    // peut fermer la position en même temps que les protections posées ici.
    const unmanaged = triggers.filter(
      (o) => !PROTECTIVE_KIND_BY_ORDER_TYPE.has(o.orderType),
    );
    if (unmanaged.length > 0) {
      this.logger.warn(
        `[${assetName}] ${unmanaged.length} reduce-only trigger order(s) of a type this gateway does not manage, left untouched: ` +
          unmanaged
            .map(
              (o) =>
                `${o.orderType} oid ${o.oid} (${o.side === 'A' ? 'SELL' : 'BUY'} ${o.sz}, "${o.triggerCondition}")`,
            )
            .join('; '),
      );
    }

    const existing: ExistingProtectiveOrder[] = triggers
      .flatMap((o) => {
        const kind = PROTECTIVE_KIND_BY_ORDER_TYPE.get(o.orderType);
        return kind === undefined ? [] : [{ order: o, kind }];
      })
      .map(({ order: o, kind }) => ({
        oid: o.oid,
        kind,
        // Écrit comme la demande le sera. Hyperliquid rend un prix entier avec
        // une décimale (« 1103.0 ») quand `formatPrice` rend « 1103 » : les
        // comparer tels quels jugeait changé un ordre identique, et le modifiait
        // à chaque passage avec un nouvel oid. Mesuré le 2026-09-22.
        price: this.canonicalOrRaw(o.triggerPx, assetName, 'price'),
        sz: this.canonicalOrRaw(o.sz, assetName, 'size'),
        isMarket: o.orderType.toLowerCase().includes('market'),
      }))
      .sort((a, b) => Number(a.price) - Number(b.price));

    let openOrder: HLFrontendOpenOrder | undefined;
    existing.forEach((o) => {
      openOrder = openOrders.find((r) => r.oid === o.oid);
      this.logger.log(
        `Existing open order [${assetName}]: ${o.oid} [${o.kind}] ${openOrder ? (openOrder.side === 'B' ? 'BUY' : 'SELL') : '?'} ${o.sz} @ ${o.price}`,
      );
    });

    const existingTp = existing.filter((o) => o.kind === 'tp');
    const existingSl = existing.filter((o) => o.kind === 'sl');

    // 2️⃣ Desired state
    const desiredTp = pTPs ?? [];
    const desiredSl = pSLs ?? [];

    // 3️⃣ Diff
    const tpDiff = this.diffProtectiveOrders(
      assetName,
      isBuy,
      'tp',
      existingTp,
      desiredTp,
    );

    const slDiff = this.diffProtectiveOrders(
      assetName,
      isBuy,
      'sl',
      existingSl,
      desiredSl,
    );

    const realTPModifies = this.filterUnchangedOrders({
      modList: tpDiff.modifies,
      existing,
      assetName,
    });
    const realSLModifies = this.filterUnchangedOrders({
      modList: slDiff.modifies,
      existing,
      assetName,
    });

    // 4️⃣ batchModify (priority)
    const modifies = [...realTPModifies, ...realSLModifies];

    const ignoredCount =
      tpDiff.modifies.length + slDiff.modifies.length - modifies.length;
    if (ignoredCount > 0) {
      this.logger.debug(
        `${ignoredCount} protective orders unchanged, skipping modify.`,
      );
    }

    // Ce qu'on a dû renoncer à lire dans la réponse du lot de modifications (voir plus bas, avant le `return`) : consigné au
    // journal dès que la réponse arrive, levé seulement après annulations et créations. `logged` et `thrown` disent la même
    // chose pour deux lecteurs, le journal et l'appelant.
    let modifyFailure:
      | { code: string; logged: string; thrown: string }
      | undefined;

    // Chaque écart du plan à la fin, en une phrase : une modification refusée qu'on ne peut pas rétablir, une création
    // refusée — une protection qui manque —, ou une annulation non confirmée — un ordre périmé peut-être encore au carnet. Même règle que `modifyFailure` : consigné tout de suite, levé en fin de plan.
    // Avant le 2026-11-09, ces cas n'étaient que journalisés, et le bot recevait un compte rendu où il manquait un stop sans
    // que rien ne le dise : il lit `protected` dès qu'une autre protection a bougé (`hl-protection.service.ts`).
    const incomplete: string[] = [];

    if (modifies.length > 0) {
      const bathModifyRes = await this.tradeService.batchModifyOrders(
        modifies,
        isTestnet,
      );

      const answered =
        bathModifyRes?.status === 'ok'
          ? bathModifyRes.response?.data?.statuses
          : undefined;

      if (
        bathModifyRes?.status === 'ok' &&
        Array.isArray(answered) &&
        answered.length === modifies.length
      ) {
        const bmStatus = bathModifyRes.response.data.statuses;
        const refused: {
          modify: HLModifyInput;
          error: string;
          isTp: boolean;
        }[] = [];

        modifies.forEach((m, index) => {
          const status = bmStatus[index];
          const isTp = tpDiff.modifies.some((tpM) => tpM.oid === m.oid);

          const newOid = status?.resting?.oid ?? status?.filled?.oid;
          if (newOid !== undefined) {
            if (isTp) {
              result.tp.updated.push(newOid);
            } else {
              result.sl.updated.push(newOid);
            }
          } else if (status?.error) {
            this.logger.error(
              `Failed to modify order ${m.oid}: ${status.error}`,
            );
            refused.push({ modify: m, error: status.error, isTp });
          } else {
            // Ni nouvel oid ni erreur (un élément `null`, un objet inconnu) : avant, `if (!status) return;` le sautait
            // sans un mot. On ne sait pas ce que l'ordre est devenu : on ne l'écrit pas, on le dit.
            incomplete.push(
              `${isTp ? 'TP' : 'SL'} ${m.oid}: the batchModify answered ${JSON.stringify(status)} for it, neither a new oid nor an error, so its outcome is unknown`,
            );
          }
        });

        // Le repli ne suppose plus que l'ordre refusé est intact : il lit son statut (voir `planAfterRefusedModify`).
        for (const { modify, error, isTp } of refused) {
          await this.planAfterRefusedModify(
            modify,
            error,
            isTp ? tpDiff : slDiff,
            isTp ? 'TP' : 'SL',
            incomplete,
            isTestnet,
          );
        }
      } else if (bathModifyRes?.status === 'ok') {
        // Un « ok » dont les statuts ne se comptent pas un par modification. L'ordre des statuts est le SEUL lien entre une
        // réponse et un ordre ; or la page des erreurs d'Hyperliquid (lue en brut le 2026-10-27) dit qu'une pré-validation en
        // échec rend UNE seule erreur pour tout le lot, que la réponse peut être dupliquée n fois avant d'être remise au
        // callback, et recommande de traiter ce cas. ⚠️ Elle ne parle que des erreurs d'ordre et d'annulation : rien sur
        // `modify`, dont les exemples de réponse sont vides dans la page de l'endpoint. Que cette erreur unique existe pour un
        // `batchModify`, et qu'elle arrive en `ok` à un statut plutôt qu'en `err`, n'est pas mesuré : les deux sont couverts
        // (ici, et par la branche suivante). Avant, `if (!status) return;` sautait sans un mot les modifications sans
        // statut, et le repli par annulation + recréation ne s'appliquait qu'à la première (reproduit avec un double le
        // 2026-10-27 : la modification du stop disparaissait sans trace, rien dans le journal ni dans le compte rendu).
        // On n'attribue donc RIEN (ni `updated`, ni repli par ordre) : un statut posé sur le mauvais ordre serait pire qu'un
        // statut absent. Même suite que le refus d'ensemble : consigner, finir le plan, lever.
        const count = Array.isArray(answered) ? answered.length : 'no';
        const rawAnswer = JSON.stringify(bathModifyRes);
        modifyFailure = {
          code: 'EXCHANGE_BATCH_MODIFY_UNMATCHED',
          logged: `batchModify of ${modifies.length} protective order(s) answered ok with ${count} status(es), which cannot be matched one to one: ${rawAnswer}`,
          thrown:
            `Hyperliquid answered the batchModify of ${modifies.length} protective order(s) with ${count} status(es), which cannot be matched one to one, ` +
            `so none is reported as applied although some may have been: ${rawAnswer}`,
        };
        this.logger.error(modifyFailure.logged);
      } else {
        // Toute réponse qui n'est pas un « ok » (l'enveloppe `{ status: 'err', response }`, un objet vide, rien) : avant,
        // ce bloc sautait en silence. Ici on consigne, et on NE lève PAS encore : ce qui protège doit partir d'abord.
        // `JSON.stringify(undefined)` rend `undefined`, pas une chaîne : sans le repli, une absence de réponse passerait pour
        // « pas de refus ».
        const rawAnswer: string | undefined = JSON.stringify(bathModifyRes);
        const raw = rawAnswer ?? 'no answer';
        modifyFailure = {
          code: 'EXCHANGE_BATCH_MODIFY_REFUSED',
          logged: `batchModify of ${modifies.length} protective order(s) refused as a whole: ${raw}`,
          thrown: `Hyperliquid refused the batchModify of ${modifies.length} protective order(s) as a whole: ${raw}`,
        };
        this.logger.error(modifyFailure.logged);
      }
    }

    // 5️⃣ Cancels
    //
    // Une annulation que l'exchange ne confirme pas `success` va dans `incomplete`, comme une création refusée. Avant le
    // 2026-11-14, elle n'était que journalisée : l'ordre périmé — un ancien stop, un TP à un niveau que la stratégie ne
    // demande plus — pouvait rester au carnet, et le bot comptait la paire `protected` jusqu'à son passage suivant
    // (6 heures pour une 1D). Le 422 de fin de plan la lui fait marquer `unprotected` : alerte, et reprise à la minute,
    // qui relit le carnet.
    //
    // La réponse se lit sans supposer sa forme (`?.`) : une `TypeError` ici, avant l'étape 6, empêchait la pose des
    // nouveaux stops — la même faute que celle corrigée le 2026-10-27 sur les créations. Les deux formes de réponse sont
    // celles de la doc (`exchange-endpoint`, « Cancel order(s) », lue en brut le 2026-11-14) : `statuses: ["success"]`, et
    // `statuses: [{ error: "Order was never placed, already canceled, or filled." }]`. La page des erreurs ajoute qu'une
    // pré-validation en échec rend UNE seule erreur pour tout le lot : un statut absent n'est donc pas une confirmation.
    //
    // « already canceled, or filled » ne se tranche pas : annulé, l'ordre a disparu comme voulu ; exécuté, la position a
    // changé sous le plan. On le rapporte, et la reprise relit le carnet.
    const cancels = [...tpDiff.cancels, ...slDiff.cancels];

    if (cancels.length > 0) {
      const cancelRes = await this.tradeService.cancelOrder(
        cancels.map((oid) => ({
          asset: assetId,
          oid,
        })),
        isTestnet,
      );

      const kindOf = (oid: HLOid) =>
        tpDiff.cancels.includes(oid) ? 'TP' : 'SL';
      const statuses: unknown =
        cancelRes?.status === 'ok'
          ? cancelRes.response?.data?.statuses
          : undefined;

      if (Array.isArray(statuses)) {
        cancels.forEach((oid, index) => {
          const status: unknown = statuses[index];
          if (status === 'success') {
            if (tpDiff.cancels.includes(oid)) {
              result.tp.cancelled.push(oid);
            } else {
              result.sl.cancelled.push(oid);
            }
            return;
          }
          const raw = JSON.stringify(status) ?? 'no status';
          this.logger.error(`Failed to cancel order ${oid}: ${raw}`);
          incomplete.push(
            `${kindOf(oid)} ${oid}: the cancel was not confirmed (${raw}), so it may still be on the book`,
          );
        });
      } else {
        const raw = JSON.stringify(cancelRes) ?? 'no answer';
        this.logger.error(
          `Cancel batch of ${cancels.length} protective order(s) not accepted: ${raw}`,
        );
        for (const oid of cancels) {
          incomplete.push(
            `${kindOf(oid)} ${oid}: the cancel batch was not accepted (${raw}), so it may still be on the book`,
          );
        }
      }
    }

    // 6️⃣ Creates
    for (const [kind, creates] of [
      ['tp', tpDiff.creates],
      ['sl', slDiff.creates],
    ] as const) {
      for (const item of creates) {
        const res = await this.tradeService.placeOrder({
          order: this.toHLOrderDetails({
            assetName,
            isBuy,
            sz: item.sz,
            price: item.price,
            isMarket: item.isMarket,
            kind,
          }),
          isTestnet,
        });
        // Lu sans supposer la forme : une enveloppe `err` porte une chaîne dans `response`, et l'ancien
        // `res.response.data.statuses[0]` levait alors un `TypeError` qui interrompait le reste du plan.
        const oStatus = res?.response?.data?.statuses?.[0];
        const oid = oStatus?.resting?.oid ?? oStatus?.filled?.oid;
        if (oid !== undefined) {
          result[kind].created.push(oid);
        } else {
          const raw = JSON.stringify(res) ?? 'no answer';
          this.logger.error(`Order creation failed: ${raw}`);
          incomplete.push(
            `${kind.toUpperCase()} at ${item.price} (size ${item.sz}): the creation was not accepted: ${raw}`,
          );
        }
      }
    }

    // Levé ICI et non au moment du refus : lever d'emblée laisserait sans stop une position dont le stop manque et dont un
    // TP périmé est refusé (mesuré dans une copie jetable, 2026-10-27 : l'ancien code posait le stop, une version qui lève
    // d'emblée ne le posait pas). 422 et non 502 : le bot lit une 5xx d'écriture comme `UNKNOWN_ORDER_STATE` et abandonne le
    // passage de TOUTES les paires (`nest-trading-bot`, `gateway-errors.ts`) ; un refus connu appartient à sa paire.
    //
    // ⚠️ « Les modifications ne sont pas rapportées comme appliquées » est ce que `err` veut dire d'après le format, NON
    // mesuré pour un `batchModify` : le texte d'un refus de `modify` sur un déclencheur n'est pas connu. D'où la demande de
    // relire le carnet. Pas de repli par annulation + recréation pour un lot refusé en entier : sa cause est inconnue, et ce
    // repli ouvre une fenêtre sans protection (voir `docs/sources.md`).
    const alsoMissing =
      incomplete.length > 0
        ? ` Also not in place: ${incomplete.join('; ')}.`
        : '';

    if (modifyFailure !== undefined) {
      throw new HyperliquidGatewayException(
        modifyFailure.code,
        `${modifyFailure.thrown}. ` +
          `The modifications are not reported as applied; the cancels and creations of the same plan WERE sent, accepted: ${JSON.stringify(result)}.` +
          `${alsoMissing} Read the open orders before anything else.`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // 422 pour la même raison que plus haut : un refus connu appartient à sa paire, et le bot la marque `unprotected`
    // (alerte, reprise à la minute) au lieu de compter la position comme couverte.
    if (incomplete.length > 0) {
      const message =
        `The protective plan for ${assetName} is not fully in place: ${incomplete.join('; ')}. ` +
        `What was applied: ${JSON.stringify(result)}. Read the open orders before anything else.`;
      this.logger.error(message);
      throw new HyperliquidGatewayException(
        'PROTECTIVE_PLAN_INCOMPLETE',
        message,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    return result;
  }
}
