import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { Device } from '../../../shared/taskTypes.js';
import { DeviceWindows, WindowShareProvider } from './WindowShare.js';

const device: Device = {
  id: 'pc', owner: 'me', name: 'Mac', online: true, agents: ['codex', 'claude'],
  lastSeen: '2026-12-01', transport: 'connector'
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps device windows private to the personal owner', () => {
  render(<>
    <DeviceWindows device={device} agents={device.agents} />
    <WindowShareProvider owner="me">
      <DeviceWindows device={{ ...device, owner: 'someone' }} agents={device.agents} />
      <DeviceWindows device={{ ...device, sharedFromPersonal: true }} agents={device.agents} />
      <DeviceWindows device={device} agents={[]} />
    </WindowShareProvider>
  </>);
  expect(screen.queryByText('窗口投屏')).toBeNull();
});

it('offers viewing first and puts local capture behind a separate desktop action', async () => {
  const capture = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: capture } });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const user = userEvent.setup();
  const ui = (online: boolean) => <WindowShareProvider owner="me">
    <DeviceWindows device={{ ...device, online }} agents={device.agents} />
  </WindowShareProvider>;
  const { rerender } = render(ui(false));
  await user.click(screen.getByText('窗口投屏'));
  expect(screen.getByText(/电脑已离线/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  rerender(ui(true));
  expect(screen.getByRole('button', { name: '查看 Codex' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '查看 Claude Code' })).toBeTruthy();
  expect(screen.getByText('用这台电脑的浏览器共享').closest('details')?.open).toBe(false);
  expect(capture).not.toHaveBeenCalled();
});
