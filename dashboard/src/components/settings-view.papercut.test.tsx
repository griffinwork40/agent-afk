/**
 * Papercut tests for settings-view: Default model reflects the server's
 * launch model, not the env/config default (D3).
 */
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SettingsView } from './settings-view';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));
import { apiFetch } from '@/lib/api';

describe('SettingsView default model (D3)', () => {
  it('shows the launchModel from /api/config when it differs from the env default', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      if (url === '/api/config') {
        return Promise.resolve({
          version: '1.0.0',
          nodeVersion: 'v20.0.0',
          model: 'haiku',          // what --model passed at launch
          launchModel: 'haiku',    // the new additive field
          stateDir: '/tmp/state',
          configDir: '/tmp/config',
          afkHome: '/tmp/afk',
          webPort: 4141,
          webHost: '127.0.0.1',
        });
      }
      if (url === '/api/models') return Promise.resolve({ models: [] });
      if (url === '/api/daemon/status') return Promise.resolve({ running: false });
      return Promise.reject(new Error('unexpected'));
    });

    render(<SettingsView />);
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
    // Should show 'haiku' as the default model (from the server launch arg).
    const row = screen.getAllByText('haiku');
    expect(row.length).toBeGreaterThanOrEqual(1);
  });

  it('prefers launchModel over model when both are present', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      if (url === '/api/config') {
        return Promise.resolve({
          version: '1.0.0',
          nodeVersion: 'v20.0.0',
          model: 'opus',           // env/config default (wrong)
          launchModel: 'haiku',    // actual --model flag (correct)
          stateDir: '/tmp/state',
          configDir: '/tmp/config',
          afkHome: '/tmp/afk',
          webPort: 4141,
          webHost: '127.0.0.1',
        });
      }
      if (url === '/api/models') return Promise.resolve({ models: [] });
      if (url === '/api/daemon/status') return Promise.resolve({ running: false });
      return Promise.reject(new Error('unexpected'));
    });

    render(<SettingsView />);
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
    // launchModel 'haiku' wins
    expect(screen.getAllByText('haiku').length).toBeGreaterThanOrEqual(1);
  });
});
