import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import i18n from '@/renderer/i18n';
import { applyMobileTranslations } from '../src/ui/i18nOverrides';
import { KillSwitchPanel } from '../src/ui/settings/KillSwitchPanel';
import { UltimaCore } from '../src/native/UltimaCore';

vi.mock('../src/native/UltimaCore', () => ({
  UltimaCore: { getVpnProtection: vi.fn(), openVpnSettings: vi.fn() },
}));

beforeAll(async () => {
  await i18n.changeLanguage('en');
  applyMobileTranslations(i18n);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Android VPN protection', () => {
  it('distinguishes always-on from lockdown and refreshes after system settings', async () => {
    vi.mocked(UltimaCore.getVpnProtection)
      .mockResolvedValueOnce({ alwaysOn: true, lockdown: false })
      .mockResolvedValue({ alwaysOn: true, lockdown: true });
    const { rerender } = render(<KillSwitchPanel connected />);
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(screen.getByText('On')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open VPN settings' }));
    expect(UltimaCore.openVpnSettings).toHaveBeenCalledOnce();
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getAllByText('On')).toHaveLength(2));
    rerender(<KillSwitchPanel connected={false} />);
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
  });

  it('keeps the settings link usable without a VPN and reports launch failure', async () => {
    vi.mocked(UltimaCore.openVpnSettings).mockRejectedValue(
      new Error('no settings'),
    );
    render(<KillSwitchPanel connected={false} />);
    expect(UltimaCore.getVpnProtection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open VPN settings' }));
    expect(
      await screen.findByText(/Could not open VPN settings/),
    ).toBeInTheDocument();
  });

  it('clears stale results on an unavailable policy read', async () => {
    vi.mocked(UltimaCore.getVpnProtection)
      .mockResolvedValueOnce({ alwaysOn: true, lockdown: true })
      .mockRejectedValue(new Error('service stopped'));
    render(<KillSwitchPanel connected />);
    expect(await screen.findAllByText('On')).toHaveLength(2);
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findAllByText('Unknown')).toHaveLength(2);
  });
});
