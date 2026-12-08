import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { from, lastValueFrom, Observable } from 'rxjs';

import {
  ActiveUser,
  AuthenticatedRequest,
} from '../interfaces/user-auth.interface';

/** Combien de temps un envoi est reconnu. Le navigateur renvoie aussitôt la coupure vue : c'est une marge large. */
export const SEND_MEMORY_MS = 60 * 60 * 1000;

/**
 * Une écriture renvoyée par le navigateur ne s'exécute pas deux fois.
 *
 * Chromium renvoie de lui-même un `POST` dont la connexion se coupe avant la réponse, sans que l'app le
 * sache : un ordre serait posé deux fois (mesuré le 2026-12-08, `hyperliquid-mobile/docs/roadmap.md`). L'app
 * joint donc un numéro à chaque envoi (`Idempotency-Key`) ; le second exemplaire reçoit la réponse du premier,
 * attendue s'il est encore en cours.
 *
 * **Ne refuse jamais rien**, par décision : un ordre légitime bloqué serait pire que le doublon.
 * - Sans numéro (le bot, un ancien APK), rien ne change.
 * - Le contenu fait partie de la clé : un numéro réutilisé par erreur pour un autre ordre le laisse passer.
 *
 * ⚠️ En mémoire : un redémarrage entre les deux exemplaires l'oublie.
 */
@Injectable()
export class SendOnceInterceptor implements NestInterceptor {
  private readonly logger = new Logger(SendOnceInterceptor.name);
  private readonly replies = new Map<string, Promise<unknown>>();

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const { method, originalUrl } = request;
    // Absent quand la route n'a pas de garde (`internal/sync`).
    const user = request.user as ActiveUser | undefined;
    const sendId = request.headers['idempotency-key'];
    if (method !== 'POST' || !user || !sendId) return next.handle();

    const key = JSON.stringify([user.id, sendId, originalUrl, request.body]);
    const first = this.replies.get(key);
    if (first) {
      this.logger.warn(
        `[${user.username}] ${originalUrl} received again (${String(sendId)}): not executed twice, answering with the first reply`,
      );
      return from(first);
    }

    // Une promesse, et non `shareReplay` : sur une erreur, celui-ci rejouerait l'appel, donc l'ordre.
    const reply = lastValueFrom(next.handle());
    this.replies.set(key, reply);
    setTimeout(() => this.replies.delete(key), SEND_MEMORY_MS).unref();
    return from(reply);
  }
}
