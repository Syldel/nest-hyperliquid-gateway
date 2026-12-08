import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { SendOnceInterceptor } from './common/interceptors/send-once.interceptor';
import { HyperliquidModule } from './hyperliquid/hyperliquid.module';

@Module({
  imports: [HyperliquidModule],
  controllers: [],
  providers: [{ provide: APP_INTERCEPTOR, useClass: SendOnceInterceptor }],
})
export class AppModule {}
