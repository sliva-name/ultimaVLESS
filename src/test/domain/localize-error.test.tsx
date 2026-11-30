/* @vitest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '@/renderer/i18n';
import { Stage } from '@/renderer/components/home/Stage';
import {
  assertAllowInsecureNotUsed,
  assertEncryptedPublicOutbound,
  assertSupportedShadowsocksMethod,
} from '@/main/services/configGenerator/outboundCompat';
import { HAPP_ENCRYPTED_LINK_ERROR } from '@/main/services/subscription/linkParsing';
import { summarizeStartupFailure } from '@/main/services/xray/startupFailure';
import { localizeError } from '@/shared/localizeError';
import {
  createElectronApiMock,
  installElectronApiMock,
} from '@/test/electronApiMock';
import { makeAppSnapshot, makeServer } from '@/test/factories';

function thrownMessage(fn: () => void): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a throw');
}

/** Leftover English words mean the phrase table no longer matches the code. */
const ENGLISH_PROSE = /\b(?:requires|removed|instead|Set|use|is|was|for)\b/;

describe('localizeError', () => {
  it('translates the compatibility errors the config generator throws', () => {
    const messages = [
      thrownMessage(() =>
        assertEncryptedPublicOutbound({
          protocol: 'vless',
          address: 'example.com',
          streamSecurity: 'none',
        }),
      ),
      thrownMessage(() =>
        assertEncryptedPublicOutbound({
          protocol: 'trojan',
          address: 'example.com',
          streamSecurity: 'none',
        }),
      ),
      thrownMessage(() =>
        assertEncryptedPublicOutbound({
          protocol: 'hysteria',
          address: 'example.com',
          streamSecurity: 'none',
        }),
      ),
      thrownMessage(() => assertAllowInsecureNotUsed(true)),
      thrownMessage(() => assertSupportedShadowsocksMethod('none')),
      thrownMessage(() => assertSupportedShadowsocksMethod('')),
    ];
    for (const message of messages) {
      const localized = localizeError(
        `Config generation failed: ${message}`,
        'ru',
      );
      expect(localized).toMatch(/^Ошибка в конфигурации сервера: /);
      expect(localized).not.toMatch(ENGLISH_PROSE);
    }
  });

  it('keeps the reason Xray gave for exiting', () => {
    const cause = summarizeStartupFailure([
      'Failed to start: main: failed to load config files: [c.json] > infra/conf: this config must be run on version 26.10.21 or higher',
    ]);
    expect(
      localizeError(
        `Xray exited during startup (code=23, signal=none): ${cause}`,
        'ru',
      ),
    ).toBe(`Xray завершился при запуске (код 23, сигнал none): ${cause}`);
  });

  it('translates each part of a combined subscription error', () => {
    expect(
      localizeError(
        'Work: Subscription request failed: HTTP 404; Home: Could not reach the subscription server (ENOTFOUND)',
        'ru',
      ),
    ).toBe(
      'Work: Сервер подписки ответил ошибкой HTTP 404; Home: Не удалось связаться с сервером подписки (ENOTFOUND)',
    );
  });

  it('fills in values from the message', () => {
    expect(
      localizeError(
        'Port 10808 on 127.0.0.1 is already used by another program (another VPN or proxy client?). Close it and connect again.',
        'ru',
      ),
    ).toBe(
      'Порт 10808 на 127.0.0.1 занят другой программой (другим VPN или прокси-клиентом?). Закройте её и подключитесь снова.',
    );
    expect(localizeError('Switching from A to B', 'ru')).toBe(
      'Переключение с A на B',
    );
  });

  it('drops the Electron IPC prefix and leaves English text as is', () => {
    const message =
      "Error invoking remote method 'scan-conflicting-apps': Error: Subscription URL is required";
    expect(localizeError(message, 'en')).toBe('Subscription URL is required');
    expect(localizeError(message, 'ru')).toBe('Укажите адрес подписки');
  });

  it('translates the encrypted Happ link error', () => {
    const localized = localizeError(
      `Provider: ${HAPP_ENCRYPTED_LINK_ERROR}`,
      'ru',
    );
    expect(localized).toMatch(/^Provider: Это зашифрованная ссылка Happ/);
    expect(localized).not.toMatch(ENGLISH_PROSE);
  });

  it('passes through text it does not know', () => {
    expect(localizeError('something new', 'ru')).toBe('something new');
  });
});

describe('error card under the ring', () => {
  beforeAll(async () => {
    installElectronApiMock(createElectronApiMock());
    await i18n.changeLanguage('ru');
  });

  afterAll(async () => {
    await i18n.changeLanguage('en');
  });

  const failed = (connectionMode: 'tun' | 'proxy') =>
    makeAppSnapshot({
      connectionMode,
      session: {
        phase: 'failed',
        activeServerId: null,
        lastError: null,
        blockedServerIds: [],
      },
    });

  it('shows a main-process error in the UI language and offers proxy mode', async () => {
    const onModeChange = vi.fn();
    render(
      <Stage
        snapshot={failed('tun')}
        selectedServer={makeServer()}
        connectionError="TUN mode requires Administrator rights. Please approve UAC prompt or run UltimaVLESS as Administrator."
        isConnectionBusy={false}
        onToggleConnection={() => undefined}
        onModeChange={onModeChange}
        onOpenRouting={() => undefined}
        onOpenDiagnostics={() => undefined}
      />,
    );
    expect(
      await screen.findByText(
        'Для режима TUN нужны права администратора. Подтвердите запрос UAC или запустите UltimaVLESS от имени администратора.',
      ),
    ).toBeInTheDocument();
    // The ring and the card's primary action both connect again.
    expect(
      screen.getAllByRole('button', { name: 'Подключить снова' }),
    ).toHaveLength(2);
    fireEvent.click(
      screen.getByRole('button', { name: 'Перейти на «Прокси»' }),
    );
    expect(onModeChange).toHaveBeenCalledWith('proxy');
  });

  it('turns the ring into "no network" instead of a card when there is no route', async () => {
    render(
      <Stage
        snapshot={failed('proxy')}
        selectedServer={makeServer()}
        connectionError="Could not get default route. Check network connection."
        isConnectionBusy={false}
        onToggleConnection={() => undefined}
        onModeChange={() => undefined}
        onOpenRouting={() => undefined}
        onOpenDiagnostics={() => undefined}
      />,
    );
    expect(await screen.findByText('Нет сети')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Подключить' }),
    ).toBeInTheDocument();
  });
});
