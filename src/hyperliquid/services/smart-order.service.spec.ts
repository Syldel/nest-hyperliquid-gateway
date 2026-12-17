import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import {
  HLOrderStatusData,
  HLSuccessResponse,
  HLPlaceOrderResponse,
  HLOrderSize,
  HLOrderDetails,
  HLModifyInput,
  ExistingProtectiveOrder,
} from '@syldel/hl-shared-types';
import { SmartOrderService } from './smart-order.service';
import { HyperliquidApiPrivateInfoService } from './hyperliquid-api-private-info.service';
import { HyperliquidApiPublicInfoService } from './hyperliquid-api-public-info.service';
import { HyperliquidApiTradeService } from './hyperliquid-api-trade.service';
import { DecimalUtilsService } from '../utils/decimal-utils.service';
import { PriceMathService } from './price-math.service';
import { AssetRegistryService } from './asset-registry.service';
import { ValueFormatterService } from './value-formatter.service';
import { HyperliquidCollateralService } from './hyperliquid-collateral.service';
import { HyperliquidGatewayException } from '../exceptions/hyperliquid-gateway.exception';

describe('SmartOrderService', () => {
  let service: SmartOrderService;
  let privateInfoService: HyperliquidApiPrivateInfoService;
  let publicInfoService: HyperliquidApiPublicInfoService;
  let tradeService: HyperliquidApiTradeService;
  let assetRegistry: AssetRegistryService;
  let collateralService: HyperliquidCollateralService;

  let placeOrderSpy: jest.SpyInstance;
  let waitOrderSpy: jest.SpyInstance;
  let getOrderStatusSpy: jest.SpyInstance;
  let getFrontendOpenOrdersSpy: jest.SpyInstance;
  let batchModifyOrdersSpy: jest.SpyInstance;
  let cancelOrderSpy: jest.SpyInstance;
  let getAssetId: jest.SpyInstance;
  let getSzDecimals: jest.SpyInstance;
  let isPerp: jest.SpyInstance;
  let getDexForAsset: jest.SpyInstance;
  let getCollateralBalance: jest.SpyInstance;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmartOrderService,
        {
          provide: HyperliquidApiPrivateInfoService,
          useValue: {
            getOrderStatus: jest.fn(),
            getPerpAccountState: jest.fn(),
            getFrontendOpenOrders: jest.fn(),
          },
        },
        {
          provide: HyperliquidApiPublicInfoService,
          useValue: {
            getPerpMarketsWithPrices: jest.fn(),
          },
        },
        {
          provide: HyperliquidApiTradeService,
          useValue: {
            placeOrder: jest.fn(),
            batchModifyOrders: jest.fn(),
            cancelOrder: jest.fn(),
          },
        },
        DecimalUtilsService,
        PriceMathService,
        {
          provide: AssetRegistryService,
          useValue: {
            getAssetId: jest.fn(),
            getSzDecimals: jest.fn(),
            isPerp: jest.fn(),
            getDexForAsset: jest.fn(),
          },
        },
        ValueFormatterService,
        {
          provide: HyperliquidCollateralService,
          useValue: {
            getCollateralBalance: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<SmartOrderService>(SmartOrderService);
    privateInfoService = module.get<HyperliquidApiPrivateInfoService>(
      HyperliquidApiPrivateInfoService,
    );
    publicInfoService = module.get<HyperliquidApiPublicInfoService>(
      HyperliquidApiPublicInfoService,
    );
    tradeService = module.get<HyperliquidApiTradeService>(
      HyperliquidApiTradeService,
    );
    assetRegistry = module.get<AssetRegistryService>(AssetRegistryService);
    collateralService = module.get<HyperliquidCollateralService>(
      HyperliquidCollateralService,
    );

    placeOrderSpy = jest.spyOn(tradeService, 'placeOrder');
    waitOrderSpy = jest.spyOn(service, 'waitForOrderFinalStatus');
    getOrderStatusSpy = jest.spyOn(privateInfoService, 'getOrderStatus');
    getFrontendOpenOrdersSpy = jest.spyOn(
      privateInfoService,
      'getFrontendOpenOrders',
    );
    batchModifyOrdersSpy = jest.spyOn(tradeService, 'batchModifyOrders');
    cancelOrderSpy = jest.spyOn(tradeService, 'cancelOrder');
    getAssetId = jest.spyOn(assetRegistry, 'getAssetId');
    getSzDecimals = jest.spyOn(assetRegistry, 'getSzDecimals');
    isPerp = jest.spyOn(assetRegistry, 'isPerp');
    getDexForAsset = jest.spyOn(assetRegistry, 'getDexForAsset');
    getCollateralBalance = jest.spyOn(
      collateralService,
      'getCollateralBalance',
    );
  });

  describe('instantOrder', () => {
    it('should create order', async () => {
      const marketData = [{ name: 'BTC', markPrice: '50000', szDecimals: 8 }];
      (
        publicInfoService.getPerpMarketsWithPrices as jest.Mock
      ).mockResolvedValue(marketData);
      waitOrderSpy.mockResolvedValue({
        finalStatus: 'filled',
        raw: { status: 'filled' } as HLOrderStatusData,
        timedOut: false,
      });

      const orderResponse = {
        status: 'ok',
        response: {
          type: 'order',
          data: { statuses: [{ resting: { oid: 12345 } }] },
        },
      };
      placeOrderSpy.mockResolvedValue(orderResponse);

      const params = {
        assetName: 'BTC',
        isBuy: true,
        size: { type: 'quote', usdc: '500' } as HLOrderSize,
      };

      const result = await service.instantOrder(params);

      expect(placeOrderSpy).toHaveBeenCalled();
      expect(result).toEqual({ status: 'filled' });
      expect(waitOrderSpy).toHaveBeenCalled();
    });

    it('should retry when order returns an "post only" error', async () => {
      const marketData = [{ name: 'BTC', markPrice: '50000', szDecimals: 8 }];
      (
        publicInfoService.getPerpMarketsWithPrices as jest.Mock
      ).mockResolvedValue(marketData);
      waitOrderSpy.mockResolvedValue({
        finalStatus: 'filled',
        raw: { status: 'filled' } as HLOrderStatusData,
        timedOut: false,
      });

      const errorResponse: HLSuccessResponse<HLPlaceOrderResponse> = {
        status: 'ok',
        response: {
          type: 'order',
          data: {
            statuses: [
              { error: 'post only order would have immediately matched' },
            ],
          },
        },
      };

      const successResponse: HLSuccessResponse<HLPlaceOrderResponse> = {
        status: 'ok',
        response: {
          type: 'order',
          data: {
            statuses: [{ resting: { oid: 123456 } }],
          },
        },
      };

      placeOrderSpy
        .mockResolvedValueOnce(errorResponse)
        .mockResolvedValueOnce(successResponse);

      const size: HLOrderSize = { type: 'base', sz: '0.01' };

      await service.instantOrder({
        assetName: 'BTC',
        isBuy: true,
        size,
        maxRetries: 2,
        delayMs: 0,
      });

      expect(placeOrderSpy).toHaveBeenCalledTimes(2);
      expect(waitOrderSpy).toHaveBeenCalled();
    });

    it('should not retry when order returns an "insufficient margin" error', async () => {
      const marketData = [{ name: 'BTC', markPrice: '50000', szDecimals: 8 }];
      (
        publicInfoService.getPerpMarketsWithPrices as jest.Mock
      ).mockResolvedValue(marketData);

      const errorResponse: HLSuccessResponse<HLPlaceOrderResponse> = {
        status: 'ok',
        response: {
          type: 'order',
          data: {
            statuses: [{ error: 'insufficient margin' }],
          },
        },
      };

      placeOrderSpy.mockResolvedValueOnce(errorResponse);

      const size: HLOrderSize = { type: 'base', sz: '0.01' };

      await expect(
        service.instantOrder({
          assetName: 'BTC',
          isBuy: true,
          size,
          maxRetries: 2,
          delayMs: 0,
        }),
      ).rejects.toMatchObject({
        response: {
          error: 'INSUFFICIENT_MARGIN',
        },
      });

      expect(placeOrderSpy).toHaveBeenCalledTimes(1);
      expect(waitOrderSpy).not.toHaveBeenCalled();
    });

    // Le DTO borne une requête HTTP ; un appel interne n'en a pas. Sans cette borne, un refus post-only répété faisait
    // partir autant d'ordres qu'on en demandait (voir `INSTANT_ORDER_LIMITS`).
    it('never places more than six orders, whatever number of retries it is asked for', async () => {
      (
        publicInfoService.getPerpMarketsWithPrices as jest.Mock
      ).mockResolvedValue([{ name: 'BTC', markPrice: '50000', szDecimals: 8 }]);
      // Le texte de refus post-only mesuré le 2026-11-09 (`docs/sources.md`), sans le préfixe propre au `modify`.
      placeOrderSpy.mockResolvedValue({
        status: 'ok',
        response: {
          type: 'order',
          data: {
            statuses: [
              {
                error:
                  'Post only order would have immediately matched, bbo was 74940@74941.',
              },
            ],
          },
        },
      });

      await expect(
        service.instantOrder({
          assetName: 'BTC',
          isBuy: true,
          size: { type: 'base', sz: '0.01' },
          maxRetries: 1_000_000,
          delayMs: 0,
        }),
      ).rejects.toBeDefined();

      expect(placeOrderSpy).toHaveBeenCalledTimes(6);
    });

    /**
     * Le 2026-12-12, la sortie d'un long de 0,25 n'est remplie que de 0,15. Le reste, 0,1 (8,31 $), était refusé **ici** :
     * Hyperliquid l'a accepté quatre minutes plus tard, par une route sans ce contrôle.
     */
    describe('the $10 minimum', () => {
      const send = (reduceOnly: boolean) => {
        (
          publicInfoService.getPerpMarketsWithPrices as jest.Mock
        ).mockResolvedValue([
          { name: 'xyz:BRENTOIL', markPrice: '83.06', szDecimals: 2 },
        ]);
        return service.instantOrder({
          assetName: 'xyz:BRENTOIL',
          isBuy: false,
          reduceOnly,
          size: { type: 'base', sz: '0.1' },
          tif: 'Ioc',
        });
      };

      it('sends what closes a position, however little it is worth: the exchange decides', async () => {
        placeOrderSpy.mockResolvedValue({
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ filled: { oid: 1, totalSz: '0.1' } }] },
          },
        });
        const filled = { status: 'filled' } as HLOrderStatusData;
        waitOrderSpy.mockResolvedValue({
          finalStatus: 'filled',
          raw: filled,
          timedOut: false,
        });

        await expect(send(true)).resolves.toEqual(filled);

        expect(placeOrderSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            order: expect.objectContaining({
              sz: '0.1',
              reduceOnly: true,
            }) as unknown,
          }),
        );
      });

      // Le texte mesuré le 2026-10-20, sur un morceau de position : le reduce-only ne l'exempte pas.
      it('names the refusal of the exchange the same way, and does not place again', async () => {
        placeOrderSpy.mockResolvedValue({
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { error: 'Order must have minimum value of $10. asset=1' },
              ],
            },
          },
        });

        await expect(send(true)).rejects.toMatchObject({
          response: { error: 'ORDER_MIN_VALUE' },
        });
        expect(placeOrderSpy).toHaveBeenCalledTimes(1);
      });

      it('still refuses an order that opens, without sending it', async () => {
        await expect(send(false)).rejects.toMatchObject({
          response: { error: 'ORDER_MIN_VALUE' },
        });
        expect(placeOrderSpy).not.toHaveBeenCalled();
      });
    });

    /**
     * Un refus de l'action entière, et une réponse sans statut lisible : ni l'un ni l'autre ne se relance.
     *
     * Avant le 2026-11-09, le premier levait un `TypeError` (un 500, que le bot lit comme un ordre au sort inconnu et qui
     * abandonne le passage de toutes les paires), et le second faisait reposer l'ordre, qui avait peut-être été posé.
     */
    describe('an answer that is not a clear order status', () => {
      const failureOf = async (run: Promise<unknown>) => {
        const error = await run.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(HyperliquidGatewayException);
        return error as HyperliquidGatewayException;
      };

      const placeWith = async (answer: unknown) => {
        (
          publicInfoService.getPerpMarketsWithPrices as jest.Mock
        ).mockResolvedValue([
          { name: 'BTC', markPrice: '50000', szDecimals: 5 },
        ]);
        placeOrderSpy.mockResolvedValue(answer);
        return failureOf(
          service.instantOrder({
            assetName: 'BTC',
            isBuy: true,
            size: { type: 'base', sz: '0.001' },
            maxRetries: 6,
            delayMs: 0,
          }),
        );
      };

      // La forme et le texte mesurés le 2026-10-29 (agent expiré) : rien n'avait été posé.
      it('names a refusal of the whole action, with the exchange text, and does not place again', async () => {
        const error = await placeWith({
          status: 'err',
          response:
            'User or API Wallet 0x18176fd945515d65b66f3c524278c6cd76202d17 does not exist.',
        });

        expect(error.getStatus()).toBe(422);
        expect(error.getResponse()).toMatchObject({
          error: 'EXCHANGE_ACTION_REFUSED',
        });
        expect(error.message).toContain('does not exist');
        expect(placeOrderSpy).toHaveBeenCalledTimes(1);
        expect(waitOrderSpy).not.toHaveBeenCalled();
      });

      it.each([
        [
          'an empty list of statuses',
          { status: 'ok', response: { type: 'order', data: { statuses: [] } } },
        ],
        ['no data', { status: 'ok', response: { type: 'order' } }],
        ['no answer', undefined],
        [
          'a status that is neither an error nor an order',
          {
            status: 'ok',
            response: { type: 'order', data: { statuses: [{}] } },
          },
        ],
      ])(
        'does not place the order again on %s: it may already be placed',
        async (_label, answer) => {
          const error = await placeWith(answer);

          expect(error.getStatus()).toBe(502);
          expect(error.getResponse()).toMatchObject({
            error: 'EXCHANGE_UNEXPECTED_RESPONSE',
          });
          expect(error.message).toContain('may have been placed');
          expect(placeOrderSpy).toHaveBeenCalledTimes(1);
        },
      );
    });
  });

  describe('waitForOrderFinalStatus', () => {
    it('should retry when order is open and return filled', async () => {
      getOrderStatusSpy
        .mockResolvedValueOnce({
          status: 'order',
          order: { status: 'open' },
        })
        .mockResolvedValueOnce({
          status: 'order',
          order: { status: 'filled' },
        });

      const result = await service.waitForOrderFinalStatus(privateInfoService, {
        oid: 123,
        isTestnet: false,
        timeoutMs: 100,
        pollIntervalMs: 10,
      });

      expect(result.finalStatus).toBe('filled');
      expect(getOrderStatusSpy).toHaveBeenCalledTimes(2);
    });

    it('should timeout if order stays open', async () => {
      getOrderStatusSpy.mockResolvedValue({
        status: 'order',
        order: { status: 'open' },
      });

      const timeoutPromise = service.waitForOrderFinalStatus(
        privateInfoService,
        {
          oid: 123,
          isTestnet: false,
          timeoutMs: 50,
          pollIntervalMs: 10,
        },
      );

      await expect(timeoutPromise).resolves.toMatchObject({
        finalStatus: 'open',
        timedOut: true,
      });

      expect(getOrderStatusSpy).toHaveBeenCalled();
    });
  });

  /**
   * Un ordre posé, puis une lecture de son état qui échoue (2026-12-12). Avant, l'erreur levait tout de suite : l'ordre
   * restait au carnet, ni suivi ni annulé, et le bot n'en recevait qu'un 500.
   *
   * L'horloge est simulée, jamais la durée : `sleep` avance `Date.now` de ce qu'on lui demande, et les délais sont ceux du
   * service (45 s, une lecture toutes les 7,5 s).
   */
  describe('an order whose status cannot always be read', () => {
    const OID = 633251077921;
    const networkCut = () =>
      new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
    const refused = (code: string) =>
      new HyperliquidGatewayException(code, code, 429);
    const statusOf = (status: string, sz = '0.25') => ({
      status: 'order',
      order: { status, order: { oid: OID, origSz: '0.25', sz } },
    });
    const canceled = {
      status: 'ok',
      response: { type: 'cancel', data: { statuses: ['success'] } },
    };
    const cancelRefused = {
      status: 'ok',
      response: {
        type: 'cancel',
        data: {
          statuses: [
            {
              error: 'Order was never placed, already canceled, or filled.',
            },
          ],
        },
      },
    };

    let now: number;
    let logged: string[];

    beforeEach(() => {
      now = 1_797_099_331_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      jest.spyOn(service, 'sleep').mockImplementation((ms: number) => {
        now += ms;
        return Promise.resolve(undefined);
      });
      logged = [];
      const record = (message: unknown) => logged.push(String(message));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(record);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(record);

      (
        publicInfoService.getPerpMarketsWithPrices as jest.Mock
      ).mockResolvedValue([
        { name: 'xyz:BRENTOIL', markPrice: '83.05', szDecimals: 2 },
      ]);
      placeOrderSpy.mockResolvedValue({
        status: 'ok',
        response: {
          type: 'order',
          data: { statuses: [{ resting: { oid: OID } }] },
        },
      });
      getAssetId.mockReturnValue(110_049);
    });

    afterEach(() => jest.restoreAllMocks());

    const enter = () =>
      service.instantOrder({
        assetName: 'xyz:BRENTOIL',
        isBuy: true,
        size: { type: 'base', sz: '0.25' },
        tif: 'Alo',
      });

    const failureOf = async (run: Promise<unknown>) => {
      const error = await run.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HyperliquidGatewayException);
      return error as HyperliquidGatewayException;
    };

    it('keeps following the order after a read that failed, and says which failure it was', async () => {
      getOrderStatusSpy
        .mockResolvedValueOnce(statusOf('open'))
        .mockRejectedValueOnce(networkCut())
        .mockResolvedValueOnce(statusOf('filled', '0'));

      await expect(enter()).resolves.toEqual(statusOf('filled', '0').order);

      expect(cancelOrderSpy).not.toHaveBeenCalled();
      expect(placeOrderSpy).toHaveBeenCalledTimes(1);
      expect(logged.join('\n')).toContain('fetch failed (read ECONNRESET)');
    });

    it('cancels an order it never managed to read, instead of leaving it on the book', async () => {
      getOrderStatusSpy.mockRejectedValue(networkCut());
      cancelOrderSpy.mockImplementation(() => {
        getOrderStatusSpy.mockResolvedValue(statusOf('canceled'));
        return Promise.resolve(canceled);
      });

      await expect(enter()).resolves.toEqual(statusOf('canceled').order);

      expect(cancelOrderSpy).toHaveBeenCalledTimes(1);
      expect(cancelOrderSpy).toHaveBeenCalledWith(
        [{ asset: 110_049, oid: OID }],
        false,
      );
    });

    // `unknownOid` : l'exchange ne connaît pas (encore) l'ordre. Rendu tel quel jusqu'au 2026-12-12 : une réponse vide.
    it('cancels an order the exchange never recognised', async () => {
      getOrderStatusSpy.mockResolvedValue({ status: 'unknownOid' });
      cancelOrderSpy.mockResolvedValue(cancelRefused);

      const error = await failureOf(enter());

      expect(cancelOrderSpy).toHaveBeenCalledTimes(1);
      expect(error.getResponse()).toMatchObject({
        error: 'UNKNOWN_ORDER_STATE',
      });
    });

    it('stays bounded when no read ever succeeds: the same wait, then three reads after the cancel', async () => {
      const start = now;
      getOrderStatusSpy.mockRejectedValue(networkCut());
      cancelOrderSpy.mockResolvedValue(canceled);

      await failureOf(enter());

      // 45 s de suivi, puis deux attentes de 2 s entre les trois relectures : loin des 180 s que le bot accorde.
      expect(now - start).toBe(49_000);
      // Six lectures pendant l'attente, une à sa fin, trois après l'annulation.
      expect(getOrderStatusSpy).toHaveBeenCalledTimes(10);
    });

    it('keeps the last state it read when the final read fails: an open order is canceled', async () => {
      getOrderStatusSpy.mockImplementation(() =>
        now - 1_797_099_331_000 < 45_000
          ? Promise.resolve(statusOf('open', '0.1'))
          : Promise.reject(networkCut()),
      );
      cancelOrderSpy.mockImplementation(() => {
        getOrderStatusSpy.mockResolvedValue(statusOf('canceled', '0.1'));
        return Promise.resolve(canceled);
      });

      await expect(enter()).resolves.toEqual(statusOf('canceled', '0.1').order);
      expect(cancelOrderSpy).toHaveBeenCalledTimes(1);
    });

    // Le 2026-12-15, une sortie en ALO est restée au carnet pendant que le prix baissait : le journal disait
    // `limitPx 82.46` et `canceled due to timeout`, sans dire d'où venait ce prix ni combien de temps l'ordre avait attendu.
    describe('what the log says about the order', () => {
      let lines: string[];

      beforeEach(() => {
        lines = [];
        jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation((message: unknown) => {
            lines.push(String(message));
          });
      });

      const placed = () => lines.find((l) => l.startsWith('Place order:'));

      it('names where the limit price of a maker order comes from', async () => {
        getOrderStatusSpy.mockResolvedValue(statusOf('filled', '0'));

        await enter();

        expect(placed()).toMatch(
          /"tif":"Alo"\}\}\} \(limitPx: one tick below the mark 83\.05, to rest as maker\)$/,
        );
      });

      it('says that the limit of a taker order is the worst price it accepts', async () => {
        getOrderStatusSpy.mockResolvedValue(statusOf('filled', '0'));

        await service.instantOrder({
          assetName: 'xyz:BRENTOIL',
          isBuy: false,
          size: { type: 'base', sz: '0.25' },
          tif: 'Ioc',
        });

        expect(placed()).toMatch(
          /\(limitPx: the mark 83\.05 - 0\.2%, the worst price accepted\)$/,
        );
      });

      it('says how long the order stayed open before its cancel', async () => {
        getOrderStatusSpy.mockResolvedValue(statusOf('open'));
        cancelOrderSpy.mockImplementation(() => {
          getOrderStatusSpy.mockResolvedValue(statusOf('canceled'));
          return Promise.resolve(canceled);
        });

        await enter();

        // Six lectures toutes les 7,5 s, puis la dernière à 45 s : l'horloge simulée n'avance que par `sleep`.
        expect(lines).toContain(`Order ${OID} canceled: still open after 45 s`);
      });

      it('says when the order was never read before its cancel', async () => {
        getOrderStatusSpy.mockRejectedValue(networkCut());
        cancelOrderSpy.mockImplementation(() => {
          getOrderStatusSpy.mockResolvedValue(statusOf('canceled'));
          return Promise.resolve(canceled);
        });

        await enter();

        expect(lines).toContain(`Order ${OID} canceled: never read in 45 s`);
      });
    });

    describe('a rate limit while the order is followed', () => {
      // Le plafond local ne freine que les lectures : l'annulation, elle, part.
      it('stops reading on the local ceiling and cancels at once', async () => {
        const start = now;
        getOrderStatusSpy.mockRejectedValue(refused('LOCAL_RATE_BUDGET'));
        cancelOrderSpy.mockResolvedValue(canceled);

        const error = await failureOf(enter());

        expect(now).toBe(start);
        expect(cancelOrderSpy).toHaveBeenCalledTimes(1);
        // Une lecture pendant l'attente, une après l'annulation : aucune relance.
        expect(getOrderStatusSpy).toHaveBeenCalledTimes(2);
        expect(error.getResponse()).toMatchObject({
          error: 'UNKNOWN_ORDER_STATE',
        });
      });

      it('answers a 429, and reads nothing more, when the pause refuses the cancel too', async () => {
        getOrderStatusSpy.mockRejectedValue(
          refused('HYPERLIQUID_RATE_LIMITED'),
        );
        cancelOrderSpy.mockRejectedValue(refused('HYPERLIQUID_RATE_LIMITED'));

        const error = await failureOf(enter());

        expect(error.getStatus()).toBe(429);
        expect(getOrderStatusSpy).toHaveBeenCalledTimes(1);
        expect(logged.join('\n')).toContain(
          `Order ${OID} may still be on the book`,
        );
      });
    });

    describe('a cancel that is not confirmed', () => {
      beforeEach(() => getOrderStatusSpy.mockResolvedValue(statusOf('open')));

      it('reads the order again when the answer of the cancel is lost: filled meanwhile, it is returned', async () => {
        cancelOrderSpy.mockImplementation(() => {
          getOrderStatusSpy.mockResolvedValue(statusOf('filled', '0'));
          return Promise.reject(networkCut());
        });

        await expect(enter()).resolves.toEqual(statusOf('filled', '0').order);
      });

      it('waits for a late status: filled meanwhile, the order is returned even if the cancel was refused', async () => {
        cancelOrderSpy.mockImplementation(() => {
          getOrderStatusSpy
            .mockResolvedValueOnce(statusOf('open'))
            .mockResolvedValue(statusOf('filled', '0'));
          return Promise.resolve(cancelRefused);
        });

        await expect(enter()).resolves.toEqual(statusOf('filled', '0').order);
      });

      // Rendu comme une réponse ordinaire, le bot enverrait le reste en IOC, l'ordre encore au carnet.
      it.each([
        ['refused', () => cancelOrderSpy.mockResolvedValue(cancelRefused)],
        [
          'refused as a whole',
          () =>
            cancelOrderSpy.mockResolvedValue({
              status: 'err',
              response: 'User or API Wallet 0x0 does not exist.',
            }),
        ],
        ['lost', () => cancelOrderSpy.mockRejectedValue(networkCut())],
      ])(
        'never returns an order still open when its cancel is %s',
        async (_label, arrange) => {
          arrange();

          const error = await failureOf(enter());

          expect(error.getStatus()).toBe(500);
          expect(error.getResponse()).toMatchObject({
            error: 'UNKNOWN_ORDER_STATE',
          });
          expect(error.message).toContain('still on the book');
          expect(placeOrderSpy).toHaveBeenCalledTimes(1);
        },
      );
    });

    /**
     * L'annulation est confirmée, l'ordre n'est plus au carnet, mais `orderStatus` le dit encore `open` (S8, 2026-11-19).
     * Sa quantité remplie est alors en retard elle aussi : le 2026-12-12, `sz` valait toujours 0,25 plusieurs secondes après
     * une exécution de 0,15 (S9). Rendue telle quelle, une entrée de 0,25 serait suivie d'un IOC de 0,25 : 0,40 en position.
     */
    describe('a confirmed cancel whose status is read late', () => {
      const cancelThenRead = (...answers: unknown[]) => {
        getOrderStatusSpy.mockResolvedValue(statusOf('open'));
        cancelOrderSpy.mockImplementation(() => {
          getOrderStatusSpy.mockReset();
          for (const answer of answers) {
            if (answer instanceof Error)
              getOrderStatusSpy.mockRejectedValueOnce(answer);
            else getOrderStatusSpy.mockResolvedValueOnce(answer);
          }
          return Promise.resolve(canceled);
        });
      };

      it('reads again until the order is over, and returns what was really filled', async () => {
        cancelThenRead(
          statusOf('open', '0.25'),
          statusOf('open', '0.25'),
          statusOf('canceled', '0.1'),
        );

        await expect(enter()).resolves.toEqual(
          statusOf('canceled', '0.1').order,
        );
        expect(cancelOrderSpy).toHaveBeenCalledTimes(1);
      });

      it('reads once when the first read is already up to date', async () => {
        cancelThenRead(statusOf('canceled', '0.1'));
        const start = now;

        await enter();

        expect(getOrderStatusSpy).toHaveBeenCalledTimes(1);
        expect(now - start).toBe(45_000);
      });

      it('reads again after a read that failed', async () => {
        cancelThenRead(networkCut(), statusOf('canceled', '0.1'));

        await expect(enter()).resolves.toEqual(
          statusOf('canceled', '0.1').order,
        );
      });

      it('says the state is unknown when it still reads as open, instead of returning a stale quantity', async () => {
        cancelThenRead(
          statusOf('open'),
          statusOf('open'),
          statusOf('open'),
          statusOf('canceled', '0.1'),
        );

        const error = await failureOf(enter());

        expect(error.getStatus()).toBe(500);
        expect(error.getResponse()).toMatchObject({
          error: 'UNKNOWN_ORDER_STATE',
        });
        expect(error.message).toContain('what it filled cannot be trusted');
        expect(getOrderStatusSpy).toHaveBeenCalledTimes(3);
      });

      it('never reads again after a rate limit', async () => {
        cancelThenRead(
          statusOf('open'),
          refused('LOCAL_RATE_BUDGET'),
          statusOf('canceled', '0.1'),
        );

        const error = await failureOf(enter());

        expect(getOrderStatusSpy).toHaveBeenCalledTimes(2);
        expect(error.getResponse()).toMatchObject({
          error: 'UNKNOWN_ORDER_STATE',
        });
      });
    });
  });

  describe('resolveQuoteFromPercent', () => {
    it('should compute quote amount from percent', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'ok',
        mode: 'unifiedAccount',
        collateralToken: 0,
        total: '1000',
        used: '650',
        collateral: 'USDC',
      });

      const result = await service.resolveQuoteFromPercent({
        percent: '0.1',
        asset: 'BTC',
        isTestnet: false,
      });

      expect(result).toBe('100');
    });

    /**
     * Le paramètre `asset` n'est pas décoratif : depuis que le collatéral se
     * dérive du catalogue, c'est lui qui détermine **dans quel actif** le solde
     * est lu. Un marché `cash:TSLA` ne se règle pas dans le même token que
     * `BTC`.
     *
     * Ces tests l'omettaient — le mock ignorait l'argument, donc ils passaient
     * avec `asset === undefined`, une forme d'appel qui ne peut pas exister en
     * production. Seul le compilateur le voyait, et ses alertes se perdaient
     * dans sept autres.
     */
    it('passes the asset through, since it decides which balance is read', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'ok',
        mode: 'unifiedAccount',
        collateralToken: 2,
        total: '1000',
        used: '0',
        collateral: 'USDT',
      });

      await service.resolveQuoteFromPercent({
        percent: '0.1',
        asset: 'cash:TSLA',
      });

      expect(getCollateralBalance).toHaveBeenCalledWith('cash:TSLA');
    });

    it('should support decimal percentages', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'ok',
        mode: 'unifiedAccount',
        collateralToken: 0,
        total: '1234.56',
        used: '650',
        collateral: 'USDC',
      });

      const result = await service.resolveQuoteFromPercent({
        percent: '0.25',
        asset: 'BTC',
      });

      expect(result).toBe('308.64');
    });

    it('should throw if percent is zero', async () => {
      await expect(
        service.resolveQuoteFromPercent({
          percent: '0',
          asset: 'BTC',
        }),
      ).rejects.toThrow();
    });

    it('should throw if percent is greater than one', async () => {
      await expect(
        service.resolveQuoteFromPercent({
          percent: '1.5',
          asset: 'BTC',
        }),
      ).rejects.toThrow();
    });

    it('should throw if account value is not positive', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'ok',
        mode: 'unifiedAccount',
        collateralToken: 0,
        total: '0',
        used: '650',
        collateral: 'USDC',
      });

      await expect(
        service.resolveQuoteFromPercent({
          percent: '0.1',
          asset: 'BTC',
        }),
      ).rejects.toThrow();
    });

    /**
     * Les trois refus portent des codes distincts, et ce n'est pas cosmétique :
     * ils désignent trois suites différentes. Approvisionner le compte ne répare
     * pas un marché dont on ignore le règlement, et changer de mode de compte ne
     * répare ni l'un ni l'autre. Tant que le collatéral introuvable rendait
     * `'0'`, les trois sortaient sous « fonds insuffisants ».
     */
    it('tells an unresolved collateral apart from a lack of funds', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'unknown-collateral',
        mode: 'unifiedAccount',
      });

      // Le nom du marché vient de la requête : le résultat du service ne le porte plus.
      const refusal = service.resolveQuoteFromPercent({
        percent: '0.1',
        asset: 'NOPE',
      });

      await expect(refusal).rejects.toMatchObject({
        response: { error: 'UNKNOWN_COLLATERAL' },
      });
      await expect(refusal).rejects.toThrow('"NOPE"');
    });

    it('tells an unreadable account mode apart from a lack of funds', async () => {
      getCollateralBalance.mockResolvedValue({
        status: 'unsupported-mode',
        mode: 'portfolioMargin',
      });

      await expect(
        service.resolveQuoteFromPercent({ percent: '0.1', asset: 'BTC' }),
      ).rejects.toMatchObject({
        response: { error: 'UNSUPPORTED_ACCOUNT_MODE' },
      });
    });
  });

  describe('placeBatchProtectiveOrders', () => {
    const assetName = 'BTC';
    const isBuy = true;

    function makeFrontendProtectiveOrder(params: {
      assetName: string;
      oid: number;
      kind: 'tp' | 'sl';
      price: string;
      sz: string;
      side: 'A' | 'B'; // 'A' = Ask (Sell), 'B' = Bid (Buy)
      isMarket?: boolean;
      timestamp?: number;
    }) {
      const {
        assetName,
        oid,
        kind,
        price,
        sz,
        side,
        isMarket = true,
        timestamp = Date.now(),
      } = params;

      const preciseOrderType =
        kind === 'tp'
          ? isMarket
            ? 'Take Profit Market'
            : 'Take Profit Limit'
          : isMarket
            ? 'Stop Market'
            : 'Stop Limit';

      const conditionText =
        kind === 'tp'
          ? `Price ${side === 'B' ? 'below' : 'above'} ${price}`
          : `Price ${side === 'B' ? 'above' : 'below'} ${price}`;

      return {
        coin: assetName,
        oid,
        sz,
        limitPx: price,
        side,
        timestamp,

        // flags Hyperliquid
        isTrigger: true,
        reduceOnly: true,
        isPositionTpsl: false,

        // frontend-only
        orderType: preciseOrderType,
        triggerPx: price,
        triggerCondition: conditionText,
        origSz: sz,
        children: [],
        cloid: null,
      };
    }

    function makeOrderFromSpec(spec: string, assetName: string) {
      const parts = spec.split('_');

      if (parts.length !== 4) {
        throw new Error(
          `Invalid spec "${spec}". Expected format: oid_sz_price_kind`,
        );
      }

      const [oidStr, sz, price, kindStr] = parts;

      if (kindStr !== 'tp' && kindStr !== 'sl') {
        throw new Error(`Invalid kind "${kindStr}" in spec "${spec}"`);
      }

      const oid = Number(oidStr);

      if (Number.isNaN(oid)) {
        throw new Error(`Invalid oid "${oidStr}" in spec "${spec}"`);
      }

      const kind = kindStr;

      return makeFrontendProtectiveOrder({
        assetName,
        oid,
        sz,
        price,
        kind,
        side: 'B',
      });
    }

    beforeEach(() => {
      getFrontendOpenOrdersSpy.mockResolvedValue([]);
      // Pas de réponse par défaut : `{}` n'est pas ce que l'exchange rend, et le gateway la traite en refus. Un test qui
      // modifie dit ce que l'exchange répond.
      cancelOrderSpy.mockResolvedValue({
        status: 'ok',
        response: {
          type: 'cancel',
          data: {
            statuses: ['success'],
          },
        },
      });
      placeOrderSpy.mockResolvedValue({});
      getAssetId.mockReturnValue(0);
      getSzDecimals.mockReturnValue(6);
      isPerp.mockReturnValue(true);
      getDexForAsset.mockReturnValue('');
    });

    it('should create new TP and SL orders and push correct oids', async () => {
      getFrontendOpenOrdersSpy.mockResolvedValue([]);

      placeOrderSpy
        .mockResolvedValueOnce({
          response: { data: { statuses: [{ resting: { oid: 1001 } }] } },
        })
        .mockResolvedValueOnce({
          response: { data: { statuses: [{ resting: { oid: 2001 } }] } },
        });

      const params = {
        assetName,
        isBuy,
        tp: [{ sz: '0.5', price: '9000' }],
        sl: [{ sz: '0.3', price: '8000' }],
      };

      const result = await service.placeBatchProtectiveOrders(params, false);

      expect(result.tp.created).toEqual([1001]);
      expect(result.sl.created).toEqual([2001]);
    });

    it('should cancel existing TP and SL orders', async () => {
      getFrontendOpenOrdersSpy.mockResolvedValue([
        makeOrderFromSpec('101_0.5_9000_tp', assetName),
        makeOrderFromSpec('102_0.3_8000_sl', assetName),
      ]);

      getAssetId.mockReturnValue(4);
      // Un statut par annulation, comme l'exchange : le double par défaut n'en rend qu'un, et depuis le 2026-11-14 une
      // annulation sans statut n'est plus comptée comme faite.
      cancelOrderSpy.mockResolvedValue({
        status: 'ok',
        response: {
          type: 'cancel',
          data: { statuses: ['success', 'success'] },
        },
      });

      const params = { assetName, isBuy }; // pas de nouveaux ordres

      await service.placeBatchProtectiveOrders(params, false);

      expect(cancelOrderSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          { oid: 101, asset: 4 },
          { oid: 102, asset: 4 },
        ]),
        false,
      );
    });

    describe('a native trailing stop on the same position', () => {
      /**
       * Recopié de `frontendOpenOrders` le 2026-11-16 (ETH, posé depuis la ligne de position de
       * l'interface Hyperliquid : `nest-trading-bot/docs/hyperliquid/live-check.md`, « Le trailing
       * stop natif »), seul `coin` changé pour l'actif de ces tests. Reduce-only et `isTrigger` : il
       * passait le filtre des protections existantes, et `mapKind` en faisait un stop.
       */
      const MEASURED_TRAILING = {
        coin: 'BTC',
        side: 'A',
        limitPx: '1481.0',
        sz: '0.0065',
        oid: 607485054558,
        timestamp: 1794866197053,
        triggerCondition: 'Activation immediate, retracement 10%, best 1828.3',
        isTrigger: true,
        triggerPx: '1645.47',
        children: [],
        isPositionTpsl: false,
        reduceOnly: true,
        orderType: 'Trailing Stop Market',
        origSz: '0.0065',
        tif: null,
        cloid: null,
      };

      let warn: jest.SpyInstance;
      beforeEach(() => {
        warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
      });
      afterEach(() => warn.mockRestore());

      it('does not cancel it as a surplus stop when the plan holds no stop', async () => {
        getFrontendOpenOrdersSpy.mockResolvedValue([MEASURED_TRAILING]);

        const result = await service.placeBatchProtectiveOrders(
          { assetName, isBuy: false },
          false,
        );

        expect(cancelOrderSpy).not.toHaveBeenCalled();
        expect(result.sl.cancelled).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            '[BTC] 1 reduce-only trigger order(s) of a type this gateway does not manage, left untouched: ' +
              'Trailing Stop Market oid 607485054558 (SELL 0.0065, "Activation immediate, retracement 10%, best 1828.3")',
          ),
        );
      });

      it('does not modify it into the planned stop: the stop is created beside it', async () => {
        getFrontendOpenOrdersSpy.mockResolvedValue([MEASURED_TRAILING]);
        placeOrderSpy.mockResolvedValueOnce({
          response: { data: { statuses: [{ resting: { oid: 3001 } }] } },
        });

        const result = await service.placeBatchProtectiveOrders(
          { assetName, isBuy: false, sl: [{ sz: '0.0065', price: '1700' }] },
          false,
        );

        expect(batchModifyOrdersSpy).not.toHaveBeenCalled();
        expect(cancelOrderSpy).not.toHaveBeenCalled();
        expect(result.sl.created).toEqual([3001]);
        expect(result.sl.updated).toEqual([]);
      });
    });

    it('should update existing TP and SL orders', async () => {
      getFrontendOpenOrdersSpy.mockResolvedValue([
        makeOrderFromSpec('101_0.5_9000_tp', assetName),
        makeOrderFromSpec('102_0.3_8000_sl', assetName),
      ]);
      batchModifyOrdersSpy.mockResolvedValue({
        status: 'ok',
        response: {
          data: {
            statuses: [{ resting: { oid: 1101 } }, { resting: { oid: 1102 } }],
          },
        },
      });

      const params = {
        assetName,
        isBuy,
        tp: [{ sz: '0.6', price: '9100' }], // modifie TP
        sl: [{ sz: '0.35', price: '8100' }], // modifie SL
      };

      await service.placeBatchProtectiveOrders(params, false);

      expect(batchModifyOrdersSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            oid: 101,
            order: expect.objectContaining({
              sz: '0.6',
              limitPx: '10010',
            }) as unknown as HLOrderDetails,
          }),
          expect.objectContaining({
            oid: 102,
            order: expect.objectContaining({
              sz: '0.35',
              limitPx: '8910',
            }) as unknown as HLOrderDetails,
          }),
        ]),
        false,
      );
    });

    it('leaves an unchanged protective order alone when Hyperliquid spells it with a decimal', async () => {
      // Test de regression du defaut mesure le 2026-09-22 lors du test en
      // conditions reelles du bot : Hyperliquid rend un prix entier avec une
      // decimale (« 1103.0 ») quand `formatPrice` rend « 1103 ». Les deux cotes
      // etaient compares en chaines, donc un take-profit inchange etait modifie
      // a chaque passage, et recevait un nouvel oid. Un stop a 1 068,1, ecrit
      // pareil des deux cotes, etait laisse tel quel — d'ou le second ordre
      // ci-dessous, qui doit lui aussi rester tranquille.
      getSzDecimals.mockReturnValue(2);
      isPerp.mockReturnValue(true);
      getAssetId.mockReturnValue(7);

      const existing = [
        makeFrontendProtectiveOrder({
          assetName,
          oid: 301,
          kind: 'tp',
          price: '1103.0',
          sz: '2.00',
          side: 'B',
        }),
        makeFrontendProtectiveOrder({
          assetName,
          oid: 302,
          kind: 'sl',
          price: '1068.1',
          sz: '2.00',
          side: 'B',
        }),
      ];
      getFrontendOpenOrdersSpy.mockResolvedValue(existing);

      await service.placeBatchProtectiveOrders(
        {
          assetName,
          isBuy,
          tp: [{ price: '1103', sz: '2' }],
          sl: [{ price: '1068.1', sz: '2' }],
        },
        false,
      );

      // Rien ne doit partir : les deux protections sont deja en place.
      expect(batchModifyOrdersSpy).not.toHaveBeenCalled();
      expect(placeOrderSpy).not.toHaveBeenCalled();
      expect(cancelOrderSpy).not.toHaveBeenCalled();
    });

    it('still modifies a protective order whose price really changed', async () => {
      // La contrepartie : normaliser les deux cotes ne doit pas rendre le
      // gateway aveugle a un vrai changement.
      getSzDecimals.mockReturnValue(2);
      isPerp.mockReturnValue(true);
      getAssetId.mockReturnValue(7);

      getFrontendOpenOrdersSpy.mockResolvedValue([
        makeFrontendProtectiveOrder({
          assetName,
          oid: 301,
          kind: 'tp',
          price: '1103.0',
          sz: '2.00',
          side: 'B',
        }),
      ]);
      batchModifyOrdersSpy.mockResolvedValue({
        status: 'ok',
        response: { data: { statuses: [{ resting: { oid: 1301 } }] } },
      });

      await service.placeBatchProtectiveOrders(
        {
          assetName,
          isBuy,
          tp: [{ price: '1104', sz: '2' }],
        },
        false,
      );

      expect(batchModifyOrdersSpy).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ oid: 301 })]),
        false,
      );
    });

    it('should update 2 orders, cancel 1 SL an add 1 TP', async () => {
      const existing = [
        makeOrderFromSpec('101_0.5_9000_tp', assetName),
        makeOrderFromSpec('102_0.3_8000_sl', assetName),
        makeOrderFromSpec('103_0.2_8100_sl', assetName),
      ];

      // DESIRED orders
      const desired = {
        assetName,
        isBuy,
        tp: [
          { price: '9100', sz: '0.6' }, // update TP 101
          { price: '9200', sz: '0.2' }, // new TP to create
        ],
        sl: [
          { price: '7900', sz: '0.25' }, // update SL 103
        ],
      };

      getFrontendOpenOrdersSpy.mockResolvedValue(existing);

      placeOrderSpy.mockResolvedValue({
        response: { data: { statuses: [{ resting: { oid: 201 } }] } },
      });

      batchModifyOrdersSpy.mockResolvedValue({
        status: 'ok',
        response: {
          data: {
            statuses: [{ resting: { oid: 1111 } }, { resting: { oid: 1222 } }],
          },
        },
      });

      getAssetId.mockReturnValue(7);

      const result = await service.placeBatchProtectiveOrders(desired, false);

      // ✅ Expectations
      expect(getFrontendOpenOrdersSpy).toHaveBeenCalled();
      expect(batchModifyOrdersSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ oid: 101 }), // TP
          expect.objectContaining({
            oid: 103,
            order: expect.objectContaining({
              limitPx: '8690',
              sz: '0.25',
            }) as unknown,
          }), // SL
        ]),
        false,
      );
      expect(placeOrderSpy).toHaveBeenCalledWith({
        isTestnet: false,
        order: {
          assetName: 'BTC',
          isBuy: true,
          limitPx: '10120',
          orderType: {
            trigger: { isMarket: true, tpsl: 'tp', triggerPx: '9200' },
          },
          reduceOnly: true,
          sz: '0.2',
        },
      });
      expect(cancelOrderSpy).toHaveBeenCalledWith(
        expect.arrayContaining([{ oid: 102, asset: 7 }]),
        false,
      );

      // Check created / updated / cancelled
      expect(result.tp.updated).toContain(1111); // TP 101 => TP 1111
      expect(result.tp.created).toContain(201); // new TP
      expect(result.tp.cancelled).toHaveLength(0);

      expect(result.sl.updated).toContain(1222); // SL 103 => SL 1222
      expect(result.sl.created).toHaveLength(0);
      expect(result.sl.cancelled).toContain(102); // SL 102 removed
    });

    it('should update 2 orders, cancel 1 TP an add 1 SL', async () => {
      const existing = [
        makeOrderFromSpec('101_0.5_9000_tp', assetName),
        makeOrderFromSpec('102_0.3_8000_sl', assetName),
        makeOrderFromSpec('104_0.4_9500_tp', assetName),
      ];

      // DESIRED orders
      const desired = {
        assetName,
        isBuy,
        tp: [{ price: '9100', sz: '0.6' }],
        sl: [
          { price: '7900', sz: '0.25' },
          { price: '7600', sz: '0.35' },
        ],
      };

      getFrontendOpenOrdersSpy.mockResolvedValue(existing);

      placeOrderSpy.mockResolvedValue({
        response: { data: { statuses: [{ resting: { oid: 201 } }] } },
      });

      batchModifyOrdersSpy.mockResolvedValue({
        status: 'ok',
        response: {
          data: {
            statuses: [{ resting: { oid: 1555 } }, { resting: { oid: 1666 } }],
          },
        },
      });

      getAssetId.mockReturnValue(7);

      const result = await service.placeBatchProtectiveOrders(desired, false);

      // ✅ Expectations
      expect(getFrontendOpenOrdersSpy).toHaveBeenCalled();
      expect(batchModifyOrdersSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ oid: 101 }), // TP
          expect.objectContaining({
            oid: 102,
            order: expect.objectContaining({
              limitPx: '8690',
              sz: '0.25',
            }) as unknown,
          }), // SL
        ]),
        false,
      );
      expect(placeOrderSpy).toHaveBeenCalledWith({
        isTestnet: false,
        order: {
          assetName: 'BTC',
          isBuy: true,
          limitPx: '8360',
          orderType: {
            trigger: { isMarket: true, tpsl: 'sl', triggerPx: '7600' },
          },
          reduceOnly: true,
          sz: '0.35',
        },
      });
      expect(cancelOrderSpy).toHaveBeenCalledWith(
        expect.arrayContaining([{ oid: 104, asset: 7 }]),
        false,
      );

      // Check created / updated / cancelled
      expect(result.tp.updated).toContain(1555); // TP 101 => TP 1555
      expect(result.tp.created).toHaveLength(0);
      expect(result.tp.cancelled).toContain(104);

      expect(result.sl.updated).toContain(1666); // SL 102 => SL 1666
      expect(result.sl.created).toContain(201);
      expect(result.sl.cancelled).toHaveLength(0);
    });

    it('should update 2 orders, cancel 1 TP and add 1 SL when short', async () => {
      const isBuy = false;

      const existing = [
        makeOrderFromSpec('101_0.5_9000_sl', assetName),
        makeOrderFromSpec('102_0.3_8000_tp', assetName),
        makeOrderFromSpec('103_0.2_7500_tp', assetName),
      ];

      const desired = {
        assetName,
        isBuy,
        tp: [{ price: '8200', sz: '0.6' }],
        sl: [
          { price: '9100', sz: '0.25' },
          { price: '9200', sz: '0.35' },
        ],
      };

      getFrontendOpenOrdersSpy.mockResolvedValue(existing);

      placeOrderSpy.mockResolvedValue({
        response: {
          data: {
            statuses: [{ resting: { oid: 201 } }],
          },
        },
      });

      batchModifyOrdersSpy.mockResolvedValue({
        status: 'ok',
        response: {
          data: {
            statuses: [{ resting: { oid: 1777 } }, { resting: { oid: 1888 } }],
          },
        },
      });

      getAssetId.mockReturnValue(7);

      const result = await service.placeBatchProtectiveOrders(desired, false);

      expect(getFrontendOpenOrdersSpy).toHaveBeenCalled();

      expect(batchModifyOrdersSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            oid: 102,
            order: expect.objectContaining({
              limitPx: '7381',
              sz: '0.6',
            }) as unknown,
          }), // TP
          expect.objectContaining({
            oid: 101,
            order: expect.objectContaining({
              limitPx: '8191',
              sz: '0.25',
            }) as unknown,
          }), // SL
        ]),
        false,
      );

      expect(cancelOrderSpy).toHaveBeenCalledWith(
        [{ oid: 103, asset: 7 }],
        false,
      );

      expect(placeOrderSpy).toHaveBeenCalledWith({
        isTestnet: false,
        order: {
          assetName: 'BTC',
          isBuy: false,
          limitPx: '8281',
          orderType: {
            trigger: {
              isMarket: true,
              tpsl: 'sl',
              triggerPx: '9200',
            },
          },
          reduceOnly: true,
          sz: '0.35',
        },
      });

      expect(result.tp.updated).toEqual([1777]); // TP 102 => TP 1777
      expect(result.tp.cancelled).toEqual([103]);
      expect(result.tp.created).toHaveLength(0);

      expect(result.sl.updated).toEqual([1888]); // SL 101 => SL 1888
      expect(result.sl.created).toEqual([201]);
      expect(result.sl.cancelled).toHaveLength(0);
    });

    /**
     * Ce que le réalignement fait d'un `batchModify` que l'exchange ne reconnaît pas comme accepté.
     *
     * Avant, `if (response.status === 'ok')` sautait tout le bloc sans un mot, puis les annulations et les créations du même
     * passage partaient : un plan qui mêle une modification et une création rendait un compte rendu NON vide alors que la
     * modification n'avait pas eu lieu, et le bot lisait `protected`.
     *
     * Ce qui compte ici est l'ORDRE : ce qui protège part d'abord, l'échec vient après. Lever dès le refus laisserait sans
     * stop une position dont le stop manque et dont un TP périmé est refusé (mesuré dans une copie jetable le 2026-10-27 :
     * l'ancien code posait le stop, une version qui lève d'emblée ne le posait pas). Le refus est donc consigné au journal tout
     * de suite, le plan se termine, puis le gateway lève en disant ce qui a été envoyé.
     *
     * ⚠️ Le TEXTE d'un refus de `modify` par l'exchange n'est pas connu (non mesuré) : les doubles n'en inventent qu'un libellé
     * neutre, que le code ne lit pas. Seule l'enveloppe `{ status: 'err', response: <texte> }` est connue, c'est celle que
     * `executeWithNonce` teste déjà (avec un texte mesuré, pour la limite par adresse).
     */
    /**
     * Une annulation prévue que l'exchange ne confirme pas. Avant le 2026-11-14, elle n'était que journalisée : l'ordre
     * périmé pouvait rester au carnet, et le bot comptait la paire couverte. Les formes de réponse sont celles de la doc
     * (`exchange-endpoint`, « Cancel order(s) », lue en brut le 2026-11-14), pas une mesure.
     */
    describe('a cancel the exchange does not confirm', () => {
      // Le SL 102 est en trop (aucun SL voulu) ; un TP neuf est à créer : une annulation et une création dans le même plan.
      const plan = {
        assetName,
        isBuy,
        tp: [{ price: '9300', sz: '0.4' }],
      };
      const missingOrder =
        'Order was never placed, already canceled, or filled.';

      const failureOf = async (run: Promise<unknown>) => {
        const error = await run.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(HyperliquidGatewayException);
        return error as HyperliquidGatewayException;
      };

      beforeEach(() => {
        getFrontendOpenOrdersSpy.mockResolvedValue([
          makeOrderFromSpec('102_0.3_8000_sl', assetName),
        ]);
        placeOrderSpy.mockResolvedValue({
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ resting: { oid: 501 } }] },
          },
        });
      });

      it('reports the order as maybe still on the book, with the exchange text', async () => {
        cancelOrderSpy.mockResolvedValue({
          status: 'ok',
          response: {
            type: 'cancel',
            data: { statuses: [{ error: missingOrder }] },
          },
        });

        const error = await failureOf(
          service.placeBatchProtectiveOrders(plan, false),
        );

        expect(error.getStatus()).toBe(422);
        expect(error.getResponse()).toMatchObject({
          error: 'PROTECTIVE_PLAN_INCOMPLETE',
        });
        expect(error.message).toContain('SL 102');
        expect(error.message).toContain('may still be on the book');
        expect(error.message).toContain(missingOrder);
        // et rien n'est compté comme annulé
        expect(error.message).toContain('"sl":{"cancelled":[]');
      });

      it('still sends the creations of the plan', async () => {
        cancelOrderSpy.mockResolvedValue({
          status: 'ok',
          response: {
            type: 'cancel',
            data: { statuses: [{ error: missingOrder }] },
          },
        });

        const error = await failureOf(
          service.placeBatchProtectiveOrders(plan, false),
        );

        expect(placeOrderSpy).toHaveBeenCalledTimes(1);
        expect(error.message).toContain('"tp":{"cancelled":[],"created":[501]');
      });

      it.each([
        [
          'an err envelope',
          {
            status: 'err',
            response: '<placeholder, not a measured message>',
          },
        ],
        // Une forme jamais vue, ni documentée : l'ancien code levait une `TypeError` sur `statuses[index]`, avant la
        // pose des nouveaux stops.
        [
          'an ok with no statuses',
          { status: 'ok', response: { type: 'cancel' } },
        ],
        ['no answer at all', undefined],
      ])(
        'reads %s as a cancel not done, without stopping the plan',
        async (_label, answer) => {
          cancelOrderSpy.mockResolvedValue(answer);

          const error = await failureOf(
            service.placeBatchProtectiveOrders(plan, false),
          );

          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(error.message).toContain('SL 102');
          expect(placeOrderSpy).toHaveBeenCalledTimes(1);
        },
      );

      // La page des erreurs : une pré-validation en échec rend UNE erreur pour tout le lot. Le statut manquant n'est pas
      // un succès, et le statut présent n'est attribué qu'à sa propre position.
      it('does not count a cancel that has no status of its own', async () => {
        getFrontendOpenOrdersSpy.mockResolvedValue([
          makeOrderFromSpec('101_0.5_9000_tp', assetName),
          makeOrderFromSpec('102_0.3_8000_sl', assetName),
        ]);
        cancelOrderSpy.mockResolvedValue({
          status: 'ok',
          response: { type: 'cancel', data: { statuses: ['success'] } },
        });

        const error = await failureOf(
          service.placeBatchProtectiveOrders({ assetName, isBuy }, false),
        );

        expect(error.message).toContain('SL 102');
        expect(error.message).not.toContain('TP 101');
        expect(error.message).toContain('"tp":{"cancelled":[101]');
      });

      it('throws nothing when every cancel is confirmed', async () => {
        await expect(
          service.placeBatchProtectiveOrders(plan, false),
        ).resolves.toMatchObject({ sl: { cancelled: [102] } });
      });
    });

    describe('a batchModify the exchange does not accept', () => {
      // Une cible périmée de deux ordres, plus un TP à créer : deux modifications et une création dans le même plan.
      const desired = {
        assetName,
        isBuy,
        tp: [
          { price: '9100', sz: '0.6' }, // modifie le TP 101
          { price: '9200', sz: '0.2' }, // à créer
        ],
        sl: [{ price: '8100', sz: '0.35' }], // modifie le SL 102
      };

      const refusedText = '<placeholder, not a measured message>';
      const refusal = { status: 'err', response: refusedText };

      let logError: jest.SpyInstance;

      beforeEach(() => {
        logError = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        getFrontendOpenOrdersSpy.mockResolvedValue([
          makeOrderFromSpec('101_0.5_9000_tp', assetName),
          makeOrderFromSpec('102_0.3_8000_sl', assetName),
        ]);
        getAssetId.mockReturnValue(7);
        placeOrderSpy.mockResolvedValue({
          response: { data: { statuses: [{ resting: { oid: 201 } }] } },
        });
      });

      afterEach(() => logError.mockRestore());

      const failureOf = async (run: Promise<unknown>) => {
        const error = await run.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(HyperliquidGatewayException);
        return error as HyperliquidGatewayException;
      };

      // La forme d'une réponse `orderStatus`, copiée de la mesure du 2026-11-09 (`nest-trading-bot/captures/order-status-…`) :
      // l'ordre, son statut, l'instant de ce statut.
      const orderStatusOf = (spec: string, status: string) => ({
        status: 'order',
        order: {
          order: makeOrderFromSpec(spec, assetName),
          status,
          statusTimestamp: 1794258427912,
        },
      });

      /**
       * Une modification refusée DANS un lot (`statuses[i].error`) : le sort de l'ordre visé se lit, il ne se suppose plus.
       *
       * Mesuré le 2026-11-09 sur le mainnet (`docs/sources.md`, « Le `modify` refusé dans un lot ») : un lot répond un statut
       * par entrée, et dans les deux cas observés l'oid de l'entrée refusée était déjà mort après la réponse — un ordre mort le
       * restait, un ordre vivant refusé était annulé par son refus. Les deux textes ci-dessous sont ceux de cette mesure. ⚠️
       * Elle portait sur des ALO, pas sur des déclencheurs : les doubles copient la FORME, le statut lu décide.
       */
      describe('a modification refused inside the batch', () => {
        const deadText = 'Cannot modify canceled or filled order';
        const crossingText =
          'Error placing new order during modify: Post only order would have immediately matched, bbo was 74940@74941.';
        const tpRefused = (text: string) => ({
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { error: text }, // le TP 101
                { resting: { oid: 1222 } }, // le SL 102, appliqué
              ],
            },
          },
        });
        // Le refus d'un ordre posé, mesuré le 2026-11-05 et le 2026-11-09 (`live-check.md`).
        const marginRefusal = {
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { error: 'Insufficient margin to place order. asset=0' },
              ],
            },
          },
        };
        const recreatedTp = {
          order: expect.objectContaining({
            orderType: {
              trigger: expect.objectContaining({
                tpsl: 'tp',
                triggerPx: '9100',
              }) as unknown,
            },
          }) as unknown,
        };

        it.each([
          ['canceled by its refusal', crossingText],
          ['already dead', deadText],
        ])(
          'recreates an order %s, without cancelling it again',
          async (_label, text) => {
            batchModifyOrdersSpy.mockResolvedValue(tpRefused(text));
            getOrderStatusSpy.mockResolvedValue(
              orderStatusOf('101_0.5_9000_tp', 'canceled'),
            );

            const result = await service.placeBatchProtectiveOrders(
              desired,
              false,
            );

            expect(getOrderStatusSpy).toHaveBeenCalledWith(101, false);
            expect(cancelOrderSpy).not.toHaveBeenCalled();
            expect(placeOrderSpy).toHaveBeenCalledWith(
              expect.objectContaining(recreatedTp),
            );
            // le TP 9200 prévu, et le TP 9100 que la modification n'a pas pu faire
            expect(placeOrderSpy).toHaveBeenCalledTimes(2);
            expect(result.tp.cancelled).toEqual([]);
            expect(result.sl.updated).toEqual([1222]);
          },
        );

        it('reads no status when no modification is refused', async () => {
          batchModifyOrdersSpy.mockResolvedValue({
            status: 'ok',
            response: {
              type: 'order',
              data: {
                statuses: [
                  { resting: { oid: 1111 } },
                  { resting: { oid: 1222 } },
                ],
              },
            },
          });

          await service.placeBatchProtectiveOrders(desired, false);

          expect(getOrderStatusSpy).not.toHaveBeenCalled();
        });

        // Le cas réaliste pour le bot : un take-profit exécuté entre la lecture du carnet et le lot. Le recréer poserait un
        // TP calculé pour une position qui n'existe plus sous cette taille.
        it.each(['filled', 'triggered'])(
          'does not recreate an order that was %s, and says the plan is out of date',
          async (state) => {
            batchModifyOrdersSpy.mockResolvedValue(tpRefused(deadText));
            getOrderStatusSpy.mockResolvedValue(
              orderStatusOf('101_0.5_9000_tp', state),
            );

            const error = await failureOf(
              service.placeBatchProtectiveOrders(desired, false),
            );

            expect(error.getStatus()).toBe(422);
            expect(error.getResponse()).toMatchObject({
              error: 'PROTECTIVE_PLAN_INCOMPLETE',
            });
            expect(error.message).toContain(`already ${state}`);
            expect(cancelOrderSpy).not.toHaveBeenCalled();
            // seule la création prévue (le TP 9200) part
            expect(placeOrderSpy).toHaveBeenCalledTimes(1);
            expect(placeOrderSpy).not.toHaveBeenCalledWith(
              expect.objectContaining(recreatedTp),
            );
            // ce qui a été appliqué est dit : le SL 102 modifié
            expect(error.message).toContain('"updated":[1222]');
          },
        );

        // « unknownOid » est la forme que la doc de l'endpoint `info` donne pour un oid inconnu (non mesurée ici).
        it.each([
          ['an unknown oid', { status: 'unknownOid' }],
          ['an empty answer', null],
        ])(
          'writes nothing for an order whose status reads as %s, and says so',
          async (_label, answer) => {
            batchModifyOrdersSpy.mockResolvedValue(tpRefused(deadText));
            getOrderStatusSpy.mockResolvedValue(answer);

            const error = await failureOf(
              service.placeBatchProtectiveOrders(desired, false),
            );

            expect(error.getResponse()).toMatchObject({
              error: 'PROTECTIVE_PLAN_INCOMPLETE',
            });
            expect(error.message).toContain('status could not be read');
            expect(cancelOrderSpy).not.toHaveBeenCalled();
            expect(placeOrderSpy).toHaveBeenCalledTimes(1);
          },
        );

        it('writes nothing for an order whose status cannot be fetched, and says why', async () => {
          batchModifyOrdersSpy.mockResolvedValue(tpRefused(deadText));
          getOrderStatusSpy.mockRejectedValue(new Error('network down'));

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(logError).toHaveBeenCalledWith(
            expect.stringContaining('network down'),
          );
          expect(cancelOrderSpy).not.toHaveBeenCalled();
        });

        it('fails, with the raw answer, when the recreation is refused', async () => {
          batchModifyOrdersSpy.mockResolvedValue(tpRefused(crossingText));
          getOrderStatusSpy.mockResolvedValue(
            orderStatusOf('101_0.5_9000_tp', 'canceled'),
          );
          placeOrderSpy.mockResolvedValue(marginRefusal);

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          expect(error.getStatus()).toBe(422);
          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(error.message).toContain('TP at 9100');
          expect(error.message).toContain('Insufficient margin');
        });

        it('says an outcome is unknown when the right-length list holds an entry with neither oid nor error', async () => {
          batchModifyOrdersSpy.mockResolvedValue({
            status: 'ok',
            response: {
              type: 'order',
              data: { statuses: [null, { resting: { oid: 1222 } }] },
            },
          });

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(error.message).toContain('TP 101');
          expect(error.message).toContain('outcome is unknown');
        });
      });

      /**
       * Une création refusée. Avant le 2026-11-09, elle n'était que journalisée : un stop manquant dont la pose était refusée
       * laissait le bot lire `protected` dès qu'une autre protection du même plan avait bougé.
       */
      describe('a creation the exchange does not accept', () => {
        const allApplied = {
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { resting: { oid: 1111 } },
                { resting: { oid: 1222 } },
              ],
            },
          },
        };

        it('fails with the raw answer when the exchange refuses the order', async () => {
          batchModifyOrdersSpy.mockResolvedValue(allApplied);
          // mesuré le 2026-11-05 et le 2026-11-09 (`live-check.md`)
          placeOrderSpy.mockResolvedValue({
            status: 'ok',
            response: {
              type: 'order',
              data: {
                statuses: [
                  { error: 'Insufficient margin to place order. asset=0' },
                ],
              },
            },
          });

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          expect(error.getStatus()).toBe(422);
          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(error.message).toContain('TP at 9200');
          expect(error.message).toContain('Insufficient margin');
          expect(error.message).toContain('"updated":[1111]');
        });

        // La forme d'un refus de l'action entière, mesurée le 2026-10-29 (agent expiré). L'ancien code levait ici un
        // `TypeError` sur `res.response.data`, et les créations suivantes du plan ne partaient pas.
        it('reads an err envelope as a refusal and still sends the next creations of the plan', async () => {
          getFrontendOpenOrdersSpy.mockResolvedValue([]);
          placeOrderSpy
            .mockResolvedValueOnce({
              status: 'err',
              response:
                'User or API Wallet 0x18176fd945515d65b66f3c524278c6cd76202d17 does not exist.',
            })
            .mockResolvedValueOnce({
              response: { data: { statuses: [{ resting: { oid: 301 } }] } },
            });

          const error = await failureOf(
            service.placeBatchProtectiveOrders(
              {
                assetName,
                isBuy,
                tp: [{ price: '9100', sz: '0.6' }],
                sl: [{ price: '8100', sz: '0.35' }],
              },
              false,
            ),
          );

          expect(error.getResponse()).toMatchObject({
            error: 'PROTECTIVE_PLAN_INCOMPLETE',
          });
          expect(error.message).toContain('does not exist');
          // le stop est quand même posé
          expect(placeOrderSpy).toHaveBeenCalledTimes(2);
          expect(error.message).toContain(
            '"sl":{"cancelled":[],"created":[301]',
          );
        });
      });

      it.each([
        ['an err envelope', refusal],
        ['an empty object', {}],
        ['a null body', null],
        ['no body at all', undefined],
      ])(
        'ends with a clear refusal (422) on %s, not with an unknown state',
        async (_label, answer) => {
          batchModifyOrdersSpy.mockResolvedValue(answer);

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          // 422 et non 502 : le bot lit une 5xx d'écriture comme « sort inconnu » et abandonne le passage de TOUTES les
          // paires (`mustAbortPass`) ; un refus connu appartient à sa paire.
          expect(error.getStatus()).toBe(422);
          expect(error.getResponse()).toMatchObject({
            error: 'EXCHANGE_BATCH_MODIFY_REFUSED',
          });
        },
      );

      // C'est le cas qui a fait écarter « lever dès le refus » : sans lui, la position reste sans stop.
      it('still places the missing stop when the modification of a stale take-profit is refused', async () => {
        getFrontendOpenOrdersSpy.mockResolvedValue([
          makeOrderFromSpec('101_0.5_9000_tp', assetName),
        ]);
        batchModifyOrdersSpy.mockResolvedValue(refusal);

        await expect(
          service.placeBatchProtectiveOrders(
            {
              assetName,
              isBuy,
              tp: [{ price: '9100', sz: '0.6' }], // modifie le TP 101
              sl: [{ price: '8100', sz: '0.35' }], // le stop MANQUE : à créer
            },
            false,
          ),
        ).rejects.toThrow('"sl":{"cancelled":[],"created":[201]');

        expect(placeOrderSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            order: expect.objectContaining({
              orderType: {
                trigger: expect.objectContaining({
                  tpsl: 'sl',
                  triggerPx: '8100',
                }) as unknown,
              },
            }) as unknown,
          }),
        );
      });

      it('carries on with the cancels and creations of the same plan, then fails saying what was sent', async () => {
        getFrontendOpenOrdersSpy.mockResolvedValue([
          makeOrderFromSpec('101_0.5_9000_tp', assetName),
          makeOrderFromSpec('102_0.3_8000_sl', assetName),
          makeOrderFromSpec('104_0.4_9500_tp', assetName),
        ]);
        batchModifyOrdersSpy.mockResolvedValue(refusal);

        const failure = service.placeBatchProtectiveOrders(
          {
            assetName,
            isBuy,
            tp: [{ price: '9100', sz: '0.6' }], // modifie le TP 101 ; le TP 104 est de trop
            sl: [
              { price: '7900', sz: '0.25' }, // modifie le SL 102
              { price: '7600', sz: '0.35' }, // à créer
            ],
          },
          false,
        );

        await expect(failure).rejects.toThrow('WERE sent');
        await expect(failure).rejects.toThrow('"cancelled":[104]');
        await expect(failure).rejects.toThrow('"created":[201]');
        expect(cancelOrderSpy).toHaveBeenCalledWith(
          expect.arrayContaining([{ oid: 104, asset: 7 }]),
          false,
        );
        expect(placeOrderSpy).toHaveBeenCalledTimes(1);
      });

      it('names in the message what was refused, with the raw answer', async () => {
        batchModifyOrdersSpy.mockResolvedValue(refusal);

        const failure = service.placeBatchProtectiveOrders(desired, false);

        await expect(failure).rejects.toThrow('2 protective order(s)');
        await expect(failure).rejects.toThrow(`"response":"${refusedText}"`);
      });

      it('logs the raw answer as an error before anything else of the plan is written', async () => {
        batchModifyOrdersSpy.mockResolvedValue(refusal);

        await expect(
          service.placeBatchProtectiveOrders(desired, false),
        ).rejects.toThrow();

        expect(logError).toHaveBeenCalledWith(
          expect.stringContaining(`"response":"${refusedText}"`),
        );
        expect(logError.mock.invocationCallOrder[0]).toBeLessThan(
          placeOrderSpy.mock.invocationCallOrder[0],
        );
      });

      it('keeps the refusal in the journal when a later write of the same plan throws', async () => {
        batchModifyOrdersSpy.mockResolvedValue(refusal);
        placeOrderSpy.mockRejectedValue(new Error('network down'));

        await expect(
          service.placeBatchProtectiveOrders(desired, false),
        ).rejects.toThrow('network down');

        expect(logError).toHaveBeenCalledWith(
          expect.stringContaining(`"response":"${refusedText}"`),
        );
      });

      // Ce que la doc invoque comme « le repli existe » n'avait aucun test : on le fige, car le traitement d'un lot refusé en
      // entier ne doit pas le toucher (un refus PAR ORDRE reste un repli par annulation + recréation, pas une exception).
      // Depuis le 2026-11-09, ce repli n'a lieu que si l'ordre refusé est encore OUVERT (voir plus bas).
      it('still falls back to cancel and recreate when the exchange refuses one order of the batch and it is still open', async () => {
        batchModifyOrdersSpy.mockResolvedValue({
          status: 'ok',
          response: {
            data: {
              statuses: [
                { error: refusedText }, // le TP 101
                { resting: { oid: 1222 } }, // le SL 102
              ],
            },
          },
        });
        getOrderStatusSpy.mockResolvedValue(
          orderStatusOf('101_0.5_9000_tp', 'open'),
        );

        const result = await service.placeBatchProtectiveOrders(desired, false);

        expect(cancelOrderSpy).toHaveBeenCalledWith(
          [{ oid: 101, asset: 7 }],
          false,
        );
        // le TP 9200 prévu, et le TP 9100 que la modification n'a pas pu faire
        expect(placeOrderSpy).toHaveBeenCalledTimes(2);
        expect(result.tp.cancelled).toEqual([101]);
        expect(result.sl.updated).toEqual([1222]);
        expect(logError).toHaveBeenCalledWith(
          expect.stringContaining('Failed to modify order 101'),
        );
      });

      /**
       * Un `ok` dont les statuts ne se comptent pas un par modification.
       *
       * L'ordre des statuts est le SEUL lien entre une réponse et un ordre. La page des erreurs d'Hyperliquid (lue en brut le
       * 2026-10-27) dit qu'une pré-validation en échec rend UNE seule erreur pour tout le lot, que la réponse peut être
       * dupliquée n fois avant d'être remise au callback, et recommande de traiter ce cas. Avant, `if (!status) return;`
       * sautait sans un mot les modifications sans statut, et le repli par annulation + recréation ne s'appliquait qu'à la
       * première : reproduit avec un double le 2026-10-27, la modification du stop disparaissait sans trace.
       *
       * ⚠️ Cette page ne parle que des erreurs d'ordre et d'annulation : rien sur `modify`. Que l'erreur unique existe pour un
       * `batchModify`, sous quelle enveloppe (`ok` à un statut, ou `err`), et quel est le texte d'une erreur de `modify`,
       * n'est PAS mesuré : les doubles construisent la FORME (une liste trop courte ou trop longue, ou absente) avec le même
       * libellé neutre que plus haut. Ce qu'ils figent est la décision : ne rien attribuer à un ordre quand on ne peut pas
       * aligner les statuts sur les modifications.
       */
      describe('an ok answer that does not hold one status per modification', () => {
        const okWith = (statuses: unknown[]) => ({
          status: 'ok',
          response: { type: 'order', data: { statuses } },
        });
        const loneError = okWith([{ error: refusedText }]);

        it.each([
          ['one error for two modifications', loneError],
          ['an empty list of statuses', okWith([])],
          [
            'a status too many',
            okWith([
              { resting: { oid: 1111 } },
              { resting: { oid: 1222 } },
              { error: refusedText },
            ]),
          ],
          [
            'no list of statuses',
            { status: 'ok', response: { type: 'order', data: {} } },
          ],
          ['no data at all', { status: 'ok', response: { type: 'order' } }],
          ['no response at all', { status: 'ok' }],
        ])('ends with a clear refusal (422) on %s', async (_label, answer) => {
          batchModifyOrdersSpy.mockResolvedValue(answer);

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          expect(error.getStatus()).toBe(422);
          expect(error.getResponse()).toMatchObject({
            error: 'EXCHANGE_BATCH_MODIFY_UNMATCHED',
          });
        });

        // Le cas qui a fait écarter « lever dès le refus » vaut ici aussi : sans lui, la position reste sans stop.
        it('still places the missing stop when the list of statuses is short', async () => {
          getFrontendOpenOrdersSpy.mockResolvedValue([
            makeOrderFromSpec('101_0.5_9000_tp', assetName),
          ]);
          batchModifyOrdersSpy.mockResolvedValue(okWith([]));

          await expect(
            service.placeBatchProtectiveOrders(
              {
                assetName,
                isBuy,
                tp: [{ price: '9100', sz: '0.6' }], // modifie le TP 101
                sl: [{ price: '8100', sz: '0.35' }], // le stop MANQUE : à créer
              },
              false,
            ),
          ).rejects.toThrow('"sl":{"cancelled":[],"created":[201]');

          expect(placeOrderSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              order: expect.objectContaining({
                orderType: {
                  trigger: expect.objectContaining({
                    tpsl: 'sl',
                    triggerPx: '8100',
                  }) as unknown,
                },
              }) as unknown,
            }),
          );
        });

        // Un seul statut ne dit pas de QUEL ordre il parle : on ne le devine pas. L'ancien code le prenait pour celui du TP 101
        // (annulation + recréation) et laissait le stop 102 en l'état, sans un mot.
        it('does not guess which order a lone error is about: no fallback, no cancel', async () => {
          batchModifyOrdersSpy.mockResolvedValue(loneError);

          await expect(
            service.placeBatchProtectiveOrders(desired, false),
          ).rejects.toThrow();

          expect(cancelOrderSpy).not.toHaveBeenCalled();
          // la seule création du plan (le TP 9200), pas la recréation du TP 101
          expect(placeOrderSpy).toHaveBeenCalledTimes(1);
          expect(logError).not.toHaveBeenCalledWith(
            expect.stringContaining('Failed to modify order'),
          );
        });

        it('credits no modification on the strength of a status it cannot match', async () => {
          batchModifyOrdersSpy.mockResolvedValue(
            okWith([{ resting: { oid: 1111 } }]),
          );

          const error = await failureOf(
            service.placeBatchProtectiveOrders(desired, false),
          );

          // `updated` reste vide des deux côtés : le 1111 n'est attribué ni au TP ni au stop
          expect(error.message).toContain(
            '"tp":{"cancelled":[],"created":[201],"updated":[]}',
          );
          expect(error.message).toContain(
            '"sl":{"cancelled":[],"created":[],"updated":[]}',
          );
        });

        it('names the counts and the raw answer in the message', async () => {
          batchModifyOrdersSpy.mockResolvedValue(loneError);

          const failure = service.placeBatchProtectiveOrders(desired, false);

          await expect(failure).rejects.toThrow('2 protective order(s)');
          await expect(failure).rejects.toThrow('1 status(es)');
          await expect(failure).rejects.toThrow(
            `"statuses":[{"error":"${refusedText}"}]`,
          );
          await expect(failure).rejects.toThrow('WERE sent');
        });

        it('logs the raw answer as an error before anything else of the plan is written', async () => {
          batchModifyOrdersSpy.mockResolvedValue(loneError);

          await expect(
            service.placeBatchProtectiveOrders(desired, false),
          ).rejects.toThrow();

          expect(logError).toHaveBeenCalledWith(
            expect.stringContaining('cannot be matched one to one'),
          );
          expect(logError).toHaveBeenCalledWith(
            expect.stringContaining(`"statuses":[{"error":"${refusedText}"}]`),
          );
          expect(logError.mock.invocationCallOrder[0]).toBeLessThan(
            placeOrderSpy.mock.invocationCallOrder[0],
          );
        });

        // La frontière : un lot d'UNE modification n'a droit qu'à UN statut, et celui-là est bien le sien. Une erreur de
        // pré-validation de tout le lot est alors indiscernable d'un refus de cet ordre : le repli par ordre s'applique, comme
        // pour tout refus par ordre (voir plus haut).
        it('still reads the only status of a one-modification batch as its own', async () => {
          getFrontendOpenOrdersSpy.mockResolvedValue([
            makeOrderFromSpec('101_0.5_9000_tp', assetName),
          ]);
          batchModifyOrdersSpy.mockResolvedValue(
            okWith([{ error: refusedText }]),
          );
          getOrderStatusSpy.mockResolvedValue(
            orderStatusOf('101_0.5_9000_tp', 'open'),
          );

          const result = await service.placeBatchProtectiveOrders(
            { assetName, isBuy, tp: [{ price: '9100', sz: '0.6' }], sl: [] },
            false,
          );

          expect(cancelOrderSpy).toHaveBeenCalledWith(
            [{ oid: 101, asset: 7 }],
            false,
          );
          expect(result.tp.cancelled).toEqual([101]);
          expect(result.tp.created).toEqual([201]);
        });
      });
    });
  });

  /**
   * Le prix limite `p` d'un ordre protecteur AU MARCHÉ : la borne que l'exchange recalcule lui-même
   * (déclencheur × 0,9 pour une vente, × 1,1 pour un achat ; un achat tronqué, une vente tronquée
   * puis relevée d'un tick) et dont il ignore le `p` qu'on lui envoie — mesuré le 2026-10-18, voir
   * `MARKET_TRIGGER_LIMIT_FACTOR` et docs/protective-order-price.md. Les valeurs sont écrites en
   * clair, pas relues depuis la constante : un test qui la relirait dirait toujours la même chose
   * qu'elle.
   */
  describe('toHLOrderDetails — limit price of a protective order', () => {
    const protective = (
      overrides: Partial<Parameters<SmartOrderService['toHLOrderDetails']>[0]>,
    ) =>
      service.toHLOrderDetails({
        assetName: 'BTC',
        kind: 'sl',
        isBuy: false,
        sz: '0.01',
        price: '81000',
        ...overrides,
      });

    beforeEach(() => {
      getSzDecimals.mockReturnValue(5); // BTC
      isPerp.mockReturnValue(true);
    });

    it('puts a market stop that sells 10 % under its trigger', () => {
      expect(protective({ isBuy: false }).limitPx).toBe('72901');
    });

    it('puts a market stop that buys 10 % over its trigger', () => {
      expect(protective({ isBuy: true, price: '81000' }).limitPx).toBe('89100');
    });

    it('gives a market take profit the same spread as a stop', () => {
      expect(protective({ kind: 'tp', isBuy: false }).limitPx).toBe('72901');
    });

    it('treats a missing isMarket as market, as the trigger itself does', () => {
      const order = protective({ isMarket: undefined });
      expect(order.orderType).toEqual({
        trigger: { isMarket: true, triggerPx: '81000', tpsl: 'sl' },
      });
      expect(order.limitPx).toBe('72901');
    });

    it('leaves the trigger itself untouched: only the limit moves', () => {
      const order = protective({});
      expect(order.orderType).toMatchObject({
        trigger: { triggerPx: '81000' },
      });
    });

    it('keeps p equal to the trigger for a limit trigger: the caller gave one price only', () => {
      const order = protective({ isMarket: false });
      expect(order.limitPx).toBe('81000');
      expect(order.orderType).toMatchObject({ trigger: { isMarket: false } });
    });

    // Le gateway est une passerelle : il ne refuse pas ce que l'exchange accepte. Mais un limite
    // égal au déclencheur est le cas MESURÉ qui reste au carnet (Stop Limit ETH, 826 secondes,
    // 2026-10-18) : il se dit, en avertissement de journal, et l'ordre part tel quel.
    describe('a limit trigger is signalled, not refused', () => {
      let warn: jest.SpyInstance;

      beforeEach(() => {
        warn = jest
          .spyOn(
            (service as unknown as { logger: { warn: () => void } }).logger,
            'warn',
          )
          .mockImplementation(() => undefined);
      });

      it('warns, naming the asset, the kind and the limit that equals the trigger', () => {
        protective({ isMarket: false, kind: 'sl', price: '81000' });

        expect(warn).toHaveBeenCalledTimes(1);
        const [firstCall] = warn.mock.calls as unknown[][];
        const message = String(firstCall[0]);
        expect(message).toContain('[BTC]');
        expect(message).toContain('SL');
        expect(message).toContain('isMarket: false');
        expect(message).toContain('81000');
        expect(message).toContain('docs/protective-order-price.md');
      });

      it('still sends the order as asked: nothing is refused or changed', () => {
        const order = protective({ isMarket: false, price: '81000' });

        expect(order.limitPx).toBe('81000');
        expect(order.reduceOnly).toBe(true);
      });

      it('says nothing for a market trigger, the default and the bot case', () => {
        protective({ isMarket: true });
        protective({ isMarket: undefined });

        expect(warn).not.toHaveBeenCalled();
      });
    });

    it('truncates a buy, and raises a sell by one tick after truncating it, as the exchange does', () => {
      // 81234 × 0,9 = 73110,6 → tronqué 73110, plus un tick : 73111.
      expect(protective({ price: '81234' }).limitPx).toBe('73111');
      // 81238 × 1,1 = 89361,8 → tronqué : 89361.
      expect(protective({ price: '81238', isBuy: true }).limitPx).toBe('89361');
      // 81838 × 0,9 = 73654,2 : l'exchange écrit 73655, pas 73654.
      expect(protective({ price: '81838' }).limitPx).toBe('73655');
    });

    it('raises a sell by one tick even when the product is exact, and leaves an exact buy alone', () => {
      // Les deux produits exacts de l'historique du compte (2026-10-18), recopiés.
      expect(protective({ price: '78130' }).limitPx).toBe('70318');
      expect(protective({ price: '79960', isBuy: true }).limitPx).toBe('87956');
    });

    /**
     * Des ordres déclenchés RÉELS, relevés dans `historicalOrders` du compte le 2026-10-18 : le
     * `limitPx` de la ligne `filled`, écrit par l'exchange, recopié. Si l'un tombe, notre `p` s'est
     * écarté de la borne qu'il applique.
     */
    it.each([
      ['BTC sell', 'BTC', 5, '81838', false, '73655'],
      ['BTC sell', 'BTC', 5, '81937', false, '73744'],
      ['BTC sell', 'BTC', 5, '78009', false, '70209'],
      ['BTC buy', 'BTC', 5, '77724', true, '85496'],
      ['BTC buy', 'BTC', 5, '77761', true, '85537'],
      ['BTC buy', 'BTC', 5, '78373', true, '86210'],
      ['SOL sell', 'SOL', 2, '85.014', false, '76.513'],
      ['SOL sell', 'SOL', 2, '85.347', false, '76.813'],
      ['SOL buy', 'SOL', 2, '82.717', true, '90.988'],
      ['SOL buy', 'SOL', 2, '84.329', true, '92.761'],
    ])(
      'writes what the exchange wrote on a triggered market order: %s %s',
      (_label, assetName, szDecimals, price, isBuy, expected) => {
        getSzDecimals.mockReturnValue(szDecimals);
        expect(protective({ assetName, price, isBuy }).limitPx).toBe(expected);
      },
    );

    it('does the arithmetic exactly: no floating point noise decides the last digit', () => {
      // 129,2 × 0,9 = 116,28 : tronqué 116.28, plus un tick, 116.29. Un produit flottant
      // 116,27999999999999 serait tronqué à 116.27, plus un tick, 116.28 : un tick de travers.
      getSzDecimals.mockReturnValue(2);
      expect(protective({ price: '129.2' }).limitPx).toBe('116.29');
      expect(protective({ price: '129.7', isBuy: true }).limitPx).toBe(
        '142.67',
      );
    });

    it('applies the spot decimals rule to a spot market', () => {
      getSzDecimals.mockReturnValue(2);
      isPerp.mockReturnValue(false);
      // Spot : jusqu'à 8 − szDecimals = 6 décimales, 5 chiffres significatifs au plus.
      // 0,123456 × 0,9 = 0,1111104 → 0,11111 ; vers le haut (vente) : 0,11112.
      expect(
        protective({ assetName: 'PURR/USDC', price: '0.123456' }).limitPx,
      ).toBe('0.11112');
    });

    it('refuses an unknown asset rather than guessing decimals', () => {
      getSzDecimals.mockReturnValue(undefined);
      expect(() => protective({ assetName: 'NOPE' })).toThrow(
        /Unknown szDecimals for: NOPE/,
      );
    });

    it('never fails silently when the price is not a plain decimal', () => {
      expect(() => protective({ price: 'abc' })).toThrow();
    });
  });

  describe('filterUnchangedOrders', () => {
    const assetName = 'ETH';
    const existing: ExistingProtectiveOrder[] = [
      { oid: 100, price: '3000', sz: '1.5', kind: 'tp', isMarket: true },
    ];

    // Ces tests ne déclaraient aucune grille : ils passaient par le repli `?? 6`, c'est-à-dire sur un
    // mensonge. ETH a `szDecimals` 4 sur l'exchange.
    beforeEach(() => {
      getSzDecimals.mockReturnValue(4);
      isPerp.mockReturnValue(true);
    });

    const createBaseModList = (
      sz: string,
      price: string,
      tpsl: 'tp' | 'sl',
      isMarket: boolean,
    ): HLModifyInput[] => [
      {
        oid: 100,
        order: {
          assetName,
          isBuy: true,
          reduceOnly: true,
          sz,
          limitPx: price,
          orderType: {
            trigger: { triggerPx: price, isMarket, tpsl },
          },
        },
      } as HLModifyInput,
    ];

    it('should return empty when price, size, tpsl and isMarket are identical', () => {
      const modList = createBaseModList('1.500', '3000', 'tp', true);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(0);
    });

    it('should return the order when only size is different', () => {
      const modList = createBaseModList('1.6', '3000', 'tp', true);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(1);
    });

    it('should return the order when only price is different', () => {
      const modList = createBaseModList('1.5', '3005', 'tp', true);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(1);
    });

    it('should return the order when both price and size are different', () => {
      const modList = createBaseModList('2.0', '3100', 'tp', true);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(1);
    });

    it('should return the order when only TPSL is different', () => {
      const modList = createBaseModList('1.5', '3000', 'sl', true);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(1);
    });

    it('should return the order when only isMarket is different', () => {
      const modList = createBaseModList('1.5', '3000', 'tp', false);
      const result = service['filterUnchangedOrders']({
        modList,
        existing,
        assetName,
      });
      expect(result).toHaveLength(1);
    });

    // Il formatait sur 6 décimales un actif inconnu du registre : une taille `1.5678` sur un actif de grille 2
    // se comparait comme telle, donc « changée » ou « inchangée » à tort. La demande, elle, doit être exacte.
    it('refuses an asset whose grid the registry does not know, instead of formatting on 6 decimals', () => {
      getSzDecimals.mockReturnValue(undefined);
      const modList = createBaseModList('1.5', '3000', 'tp', true);

      expect(() =>
        service['filterUnchangedOrders']({ modList, existing, assetName }),
      ).toThrow(/Unknown szDecimals for: ETH/);
    });
  });

  // Les ordres que l'exchange détient sont valides par construction : leur écriture canonique ne peut rien perdre.
  // Sans grille connue on ne devine pas : on les compare tels quels, et on le dit.
  describe('canonicalOrRaw', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });

    afterEach(() => warnSpy.mockRestore());

    it('writes a value the way the request will, on the grid of its own asset', () => {
      getSzDecimals.mockReturnValue(2);
      isPerp.mockReturnValue(true);

      // L'exchange rend `1103.0` quand `formatPrice` écrit `1103` : la même valeur, deux écritures.
      expect(service['canonicalOrRaw']('1103.0', 'SOL', 'price')).toBe('1103');
      expect(service['canonicalOrRaw']('1.960', 'SOL', 'size')).toBe('1.96');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('keeps the raw value, and says so, when the registry does not know the grid', () => {
      getSzDecimals.mockReturnValue(undefined);

      expect(service['canonicalOrRaw']('1103.0', 'NOPE', 'price')).toBe(
        '1103.0',
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '[NOPE] szDecimals unknown to the registry: existing protective price 1103.0 is compared raw',
        ),
      );
    });

    // `?? 6` aurait réécrit `1.500` en `1.5` sur une grille inventée : l'écriture de l'exchange n'est pas la nôtre
    // à corriger. Le brut reste le brut.
    it('does not rewrite a size on a guessed grid', () => {
      getSzDecimals.mockReturnValue(undefined);

      expect(service['canonicalOrRaw']('1.500', 'NOPE', 'size')).toBe('1.500');
    });
  });
});
