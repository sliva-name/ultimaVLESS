/* @vitest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import i18n from '@/renderer/i18n';
import { DeviceTestProfileEditor } from '@/renderer/components/DeviceTestProfileEditor';
import {
  createElectronApiMock,
  installElectronApiMock,
} from '@/test/electronApiMock';
import {
  parseDeviceTestProfile,
  serializeDeviceTestProfile,
} from '@/shared/deviceTestProfile';

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

afterEach(() => {
  localStorage.clear();
});

it('generates, imports, saves and exports the diagnostic fixture without modifying subscriptions', async () => {
  const api = createElectronApiMock();
  installElectronApiMock(api);
  const exportFile = vi.fn(async () => {});
  const copyText = vi.fn(async () => {});
  const { unmount } = render(
    <DeviceTestProfileEditor exportFile={exportFile} copyText={copyText} />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Создать профиль' }));
  await screen.findByText('test-example');
  const json = screen.getByRole('textbox', { name: 'JSON для импорта' });
  const original = parseDeviceTestProfile((json as HTMLTextAreaElement).value);
  const imported = {
    ...original,
    hwid: 'test-other-device',
    os: 'Android',
    osVersion: '17',
    deviceModel: 'Example Phone',
  };
  fireEvent.change(json, {
    target: { value: serializeDeviceTestProfile(imported) },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Импорт JSON' }));
  expect(screen.getByText('test-other-device')).toBeInTheDocument();
  expect(screen.getByText('Example Phone')).toBeInTheDocument();

  fireEvent.change(json, { target: { value: '{broken' } });
  fireEvent.click(screen.getByRole('button', { name: 'Импорт JSON' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Некорректный JSON');
  expect(screen.getByText('test-other-device')).toBeInTheDocument();
  unmount();
  render(
    <DeviceTestProfileEditor exportFile={exportFile} copyText={copyText} />,
  );
  expect(screen.getByText('Example Phone')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Экспорт JSON' }));
  await waitFor(() =>
    expect(exportFile).toHaveBeenCalledWith(
      serializeDeviceTestProfile(imported),
      'ultima-device-test-profile.json',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Копировать JSON' }));
  await waitFor(() =>
    expect(copyText).toHaveBeenCalledWith(serializeDeviceTestProfile(imported)),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Очистить' }));
  await waitFor(() =>
    expect(screen.queryByText('Example Phone')).not.toBeInTheDocument(),
  );
  expect(api.addSubscription).not.toHaveBeenCalled();
  expect(api.updateSubscription).not.toHaveBeenCalled();
  expect(api.refreshSubscriptions).not.toHaveBeenCalled();
});

it('imports a JSON file and rejects oversized files without overwriting the saved profile', async () => {
  const api = createElectronApiMock();
  installElectronApiMock(api);
  const { container } = render(<DeviceTestProfileEditor />);
  const fileInput =
    container.querySelector<HTMLInputElement>('input[type=file]')!;
  const profile = await api.createDeviceTestProfile();
  const content = serializeDeviceTestProfile(profile);
  const file = new File([content], 'profile.json', {
    type: 'application/json',
  });
  Object.defineProperty(file, 'text', { value: async () => content });
  fireEvent.change(fileInput, { target: { files: [file] } });
  await screen.findByText(profile.hwid);
  const oversized = new File([' '.repeat(8193)], 'oversized.json');
  fireEvent.change(fileInput, { target: { files: [oversized] } });
  expect(screen.getByRole('alert')).toHaveTextContent('Некорректный JSON');
  expect(screen.getByText(profile.hwid)).toBeInTheDocument();
});
