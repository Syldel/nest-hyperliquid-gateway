import { BadGatewayException, INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PureJwtUtil } from '@syldel/crypto-utils';
import request from 'supertest';
import { App } from 'supertest/types';

import { AppModule } from '../../app.module';
import { UserClient } from '../../auth/user-client.service';
import { HyperliquidConfigService } from '../../hyperliquid/config/hyperliquid-config.service';
import { AssetRegistryService } from '../../hyperliquid/services/asset-registry.service';
import { HyperliquidApiTradeService } from '../../hyperliquid/services/hyperliquid-api-trade.service';
import { MarketMetaCacheService } from '../../hyperliquid/services/market-meta-cache.service';
import { SEND_MEMORY_MS } from './send-once.interceptor';

const SECRET = 'a1'.repeat(32);

/**
 * La vraie application (modules, garde, DTO, routes), sans ce qui sort vers Hyperliquid : le service qui signe
 * est remplacé par un compteur ; ce qui lit les marchés, les clés d'agent ou le `.env` au démarrage, par rien.
 */
describe('a write received twice', () => {
  const OLD_ENV = process.env;
  let app: INestApplication<App>;
  let placeOrder: jest.Mock<Promise<unknown>, []>;

  const tokenOf = (sub: string) => {
    const iat = Math.floor(Date.now() / 1000);
    const wallet = '0x' + 'ab'.repeat(20);
    return PureJwtUtil.sign(
      { sub, wallet, username: sub, iat, exp: iat + 7200 },
      SECRET,
    );
  };

  /** Un ordre, tel que l'app l'envoie. */
  const send = ({
    id,
    sz = '0.01',
    user = 'alice',
  }: { id?: string; sz?: string; user?: string } = {}) => {
    const call = request(app.getHttpServer())
      .post('/hyperliquid/order')
      .set('Authorization', `Bearer ${tokenOf(user)}`);
    if (id) call.set('Idempotency-Key', id);
    return call.send({
      order: {
        assetName: 'ETH',
        isBuy: true,
        sz,
        limitPx: '2000',
        orderType: { limit: { tif: 'Gtc' } },
        reduceOnly: false,
      },
      grouping: 'na',
      isTestnet: false,
    });
  };

  beforeEach(async () => {
    process.env = {
      ...OLD_ENV,
      JWT_USER_SECRET: SECRET,
      JWT_SERVICE_SECRET: SECRET,
    };
    let oid = 0;
    placeOrder = jest.fn(() => Promise.resolve({ oid: ++oid }));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HyperliquidConfigService)
      .useValue({})
      .overrideProvider(UserClient)
      .useValue({})
      .overrideProvider(AssetRegistryService)
      .useValue({})
      .overrideProvider(MarketMetaCacheService)
      .useValue({})
      .overrideProvider(HyperliquidApiTradeService)
      .useValue({ placeOrder })
      .compile();
    module.useLogger(false);
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await app.close();
    process.env = OLD_ENV;
  });

  it('places one order, and answers both with its reply', async () => {
    const first = await send({ id: 'a' });
    const second = await send({ id: 'a' });
    expect(placeOrder).toHaveBeenCalledTimes(1);
    expect([first.status, first.body]).toEqual([201, { oid: 1 }]);
    expect([second.status, second.body]).toEqual([201, { oid: 1 }]);
  });

  // Sans cette ligne, rien ne dirait que le navigateur a renvoyé un ordre.
  it('leaves a line in the log', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await send({ id: 'a' });
    expect(warn).not.toHaveBeenCalled();
    await send({ id: 'a' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[alice] /hyperliquid/order received again (a)'),
    );
    warn.mockRestore();
  });

  // Le navigateur renvoie dès la coupure : le premier ordre est souvent encore en route.
  it('waits for the first one when it is still running', async () => {
    let finish!: (reply: unknown) => void;
    placeOrder.mockReturnValueOnce(new Promise((done) => (finish = done)));
    const replies = Promise.all([send({ id: 'a' }), send({ id: 'a' })]);
    await new Promise((done) => setTimeout(done, 100));
    finish({ oid: 7 });
    const bodies = (await replies).map((reply) => reply.body as unknown);
    expect(bodies).toEqual([{ oid: 7 }, { oid: 7 }]);
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  // Une issue inconnue a peut-être posé l'ordre : le second exemplaire ne doit surtout pas réessayer.
  it('does not try again after a failure', async () => {
    placeOrder.mockRejectedValueOnce(new BadGatewayException('unknown'));
    expect((await send({ id: 'a' })).status).toBe(502);
    expect((await send({ id: 'a' })).status).toBe(502);
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  // Un ordre légitime bloqué serait pire que le doublon.
  describe('never holds back a legitimate order', () => {
    it.each<[string, Parameters<typeof send>[0], Parameters<typeof send>[0]]>([
      ['the same order sent on purpose', { id: 'a' }, { id: 'b' }],
      ['two orders without a number (bot, older app)', {}, {}],
      [
        'another order under the same number',
        { id: 'a' },
        { id: 'a', sz: '2' },
      ],
      ['another account', { id: 'a' }, { id: 'a', user: 'bob' }],
    ])('%s', async (_, first, second) => {
      expect((await send(first)).status).toBe(201);
      expect((await send(second)).status).toBe(201);
      expect(placeOrder).toHaveBeenCalledTimes(2);
    });
  });

  it('forgets a number after its time, instead of keeping all of them', async () => {
    jest.useFakeTimers({
      doNotFake: ['Date', 'nextTick', 'queueMicrotask', 'setImmediate'],
    });
    await send({ id: 'a' });
    jest.advanceTimersByTime(SEND_MEMORY_MS);
    await send({ id: 'a' });
    expect(placeOrder).toHaveBeenCalledTimes(2);
  });
});
