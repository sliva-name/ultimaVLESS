import React, { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Download, FileUp, Plus, Trash2 } from 'lucide-react';
import {
  MAX_DEVICE_TEST_PROFILE_BYTES,
  parseDeviceTestProfile,
  serializeDeviceTestProfile,
  type DeviceTestProfile,
} from '@/shared/deviceTestProfile';
import { Button, ErrorText, Foot } from '@/renderer/components/ui';

const STORAGE_KEY = 'ultima-diagnostic-device-profile-v1';
const FILE_NAME = 'ultima-device-test-profile.json';

function readProfile(): DeviceTestProfile | null {
  try {
    const json = localStorage.getItem(STORAGE_KEY);
    return json ? parseDeviceTestProfile(json) : null;
  } catch {
    return null;
  }
}

async function downloadProfile(json: string, fileName: string): Promise<void> {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

interface Props {
  exportFile?: (json: string, fileName: string) => Promise<void>;
  copyText?: (json: string) => Promise<void>;
}

/** Offline diagnostic fixture. No imported values cross the backend boundary. */
export const DeviceTestProfileEditor: React.FC<Props> = ({
  exportFile = downloadProfile,
  copyText = (json) => navigator.clipboard.writeText(json),
}) => {
  const { t } = useTranslation();
  const label = (key: string) => t(`settings.diagnostics.deviceProfile.${key}`);
  const [profile, setProfile] = useState(readProfile);
  const [draft, setDraft] = useState(() =>
    profile ? serializeDeviceTestProfile(profile) : '',
  );
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const jsonId = useId();

  function save(next: DeviceTestProfile) {
    const json = serializeDeviceTestProfile(next);
    localStorage.setItem(STORAGE_KEY, json);
    setProfile(next);
    setDraft(json);
    setStatus('saved');
  }

  function importJson(json: string) {
    setError('');
    setStatus('');
    let next: DeviceTestProfile;
    try {
      next = parseDeviceTestProfile(json);
    } catch {
      setError('invalid');
      return;
    }
    try {
      save(next);
    } catch {
      setError('failed');
    }
  }

  async function run(action: () => Promise<void>) {
    setError('');
    setStatus('');
    setBusy(true);
    try {
      await action();
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  }

  const fields: [string, string | null][] = profile
    ? [
        ['HWID', profile.hwid],
        [label('os'), profile.os],
        [label('osVersion'), profile.osVersion],
        [label('model'), profile.deviceModel],
        ['User-Agent', profile.userAgent],
      ]
    : [];

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line2 bg-s1 p-3">
      <Foot>{label('hint')}</Foot>
      {profile && (
        <dl className="grid gap-2 text-xs">
          {fields.map(([name, value]) => (
            <div key={name}>
              <dt className="text-fg3">{name}</dt>
              <dd className="m-0 break-all text-fg select-text">
                {value ?? '—'}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-9"
          icon={Plus}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const next = await window.electronAPI.createDeviceTestProfile();
              save(parseDeviceTestProfile(serializeDeviceTestProfile(next)));
            })
          }
        >
          {label('generate')}
        </Button>
        <Button
          className="min-h-9"
          icon={Download}
          disabled={!profile || busy}
          onClick={() =>
            profile &&
            void run(async () => {
              await exportFile(serializeDeviceTestProfile(profile), FILE_NAME);
              setStatus('exported');
            })
          }
        >
          {label('export')}
        </Button>
        <Button
          className="min-h-9"
          icon={Copy}
          disabled={!profile || busy}
          onClick={() =>
            profile &&
            void run(async () => {
              await copyText(serializeDeviceTestProfile(profile));
              setStatus('copied');
            })
          }
        >
          {label('copy')}
        </Button>
        <Button
          className="min-h-9"
          icon={Trash2}
          disabled={(!profile && !draft) || busy}
          onClick={() =>
            void run(async () => {
              localStorage.removeItem(STORAGE_KEY);
              setProfile(null);
              setDraft('');
            })
          }
        >
          {label('clear')}
        </Button>
      </div>
      <label htmlFor={jsonId} className="text-xs text-fg2">
        {label('json')}
      </label>
      <textarea
        id={jsonId}
        className="w-full min-w-0 resize-y rounded-md border border-line2 bg-s2 p-2 text-xs font-mono text-fg min-h-28"
        rows={6}
        value={draft}
        maxLength={MAX_DEVICE_TEST_PROFILE_BYTES}
        disabled={busy}
        spellCheck={false}
        onChange={(event) => {
          setDraft(event.target.value);
          setError('');
          setStatus('');
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-9"
          variant="primary"
          disabled={!draft.trim() || busy}
          onClick={() => importJson(draft)}
        >
          {label('import')}
        </Button>
        <Button
          className="min-h-9"
          icon={FileUp}
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          {label('openFile')}
        </Button>
        <input
          ref={fileInputRef}
          hidden
          type="file"
          accept=".json,application/json"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            if (file.size > MAX_DEVICE_TEST_PROFILE_BYTES) {
              setStatus('');
              setError('invalid');
              return;
            }
            void run(async () => importJson(await file.text()));
          }}
        />
      </div>
      {error && <ErrorText>{label(error)}</ErrorText>}
      {status && (
        <p role="status" className="m-0 text-xs text-ok">
          {label(status)}
        </p>
      )}
    </div>
  );
};
