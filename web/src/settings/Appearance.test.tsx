import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AppearancePanel, AppearanceProvider } from './Appearance.js';
import * as background from './background.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('keeps the previous background if saving fails and allows a retry', async () => {
  const record = vi.spyOn(background, 'backgroundRecord')
    .mockResolvedValueOnce({ selected: 'dawn' })
    .mockRejectedValueOnce(new Error('quota'))
    .mockResolvedValueOnce({ selected: 'plain' });
  const user = userEvent.setup();
  render(<AppearanceProvider storageKey="account"><AppearancePanel /></AppearanceProvider>);
  await screen.findByText('当前背景为桃色晨曦');
  const plain = screen.getByRole('button', { name: '素白' });
  await user.click(plain);
  expect(screen.getByRole('alert').textContent).toContain('无法保存');
  expect(screen.getByRole('button', { name: '桃色晨曦' }).getAttribute('aria-pressed')).toBe('true');
  await user.click(plain);
  await waitFor(() => expect(plain.getAttribute('aria-pressed')).toBe('true'));
  expect(record).toHaveBeenLastCalledWith('account', { selected: 'plain' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('never accesses a shared background without an identity', () => {
  const record = vi.spyOn(background, 'backgroundRecord');
  render(<AppearanceProvider storageKey={null}><AppearancePanel /></AppearanceProvider>);
  expect(screen.getByRole('alert').textContent).toContain('无法识别');
  expect(screen.getByRole('button', { name: '选择图片' }).hasAttribute('disabled')).toBe(true);
  expect(record).not.toHaveBeenCalled();
});

it('rejects oversized and unsupported files before decoding', async () => {
  await expect(background.prepareBackground(new File(['abc'], 'image.svg', { type: 'image/svg+xml' }))).rejects.toThrow('JPG');
  const large = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'image.jpg', { type: 'image/jpeg' });
  await expect(background.prepareBackground(large)).rejects.toThrow('10 MB');
});
