import type { Subscription } from '@/shared/types';

export interface SubscriptionRepository {
  list(): Subscription[];
  saveAll(subscriptions: Subscription[]): void;
  add(
    data: Pick<Subscription, 'name' | 'url'> &
      Partial<Pick<Subscription, 'enabled' | 'sendHwid'>>,
  ): Subscription;
  remove(id: string): boolean;
  update(
    id: string,
    patch: Partial<Pick<Subscription, 'name' | 'url' | 'enabled' | 'sendHwid'>>,
  ): Subscription | null;
  getManualLinks(): string;
  setManualLinks(value: string): void;
}
