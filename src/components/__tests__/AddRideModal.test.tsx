// @vitest-environment jsdom

/**
 * BHARDE Phase 4 — AddRideModal Component-Level Error Tests
 *
 * Mounts the real AddRideModal component with realistic props and user-event
 * interactions to verify error rendering, visibility, clearing on Back / Edit,
 * clearing on retry, and no stale error after closing and reopening.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useReducer, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS, MOCK_GROUPS } from '../../data/mockData';
import {
  appFinancialReducer,
  createInitialAppState,
} from '../../utils/appReducer';
import { AddRideModal, type NewRidePayload } from '../AddRideModal';

afterEach(() => {
  cleanup();
});

const FRIENDLY_ERROR =
  'Unable to save this ride. Please check the selected group, fare, and passenger shares and try again.';

function AddRideModalHarness({
  failFirstSubmit = true,
}: {
  failFirstSubmit?: boolean;
}) {
  const [appState, dispatch] = useReducer(
    appFinancialReducer,
    undefined,
    () =>
      appFinancialReducer(createInitialAppState(), {
        type: 'OPEN_ADD_RIDE',
        initialGroupId: 'college-friends',
      }),
  );
  const [shouldFailNext, setShouldFailNext] = useState(failFirstSubmit);

  const handleConfirmRide = (payload: NewRidePayload) => {
    if (shouldFailNext) {
      setShouldFailNext(false);
      // Dispatch an invalid payload (mismatched totalPaise) to trigger real reducer rejection
      dispatch({
        type: 'ADD_RIDE',
        payload: { ...payload, totalPaise: payload.totalPaise + 100 },
      });
      return;
    }

    dispatch({
      type: 'ADD_RIDE',
      payload,
    });
  };

  return (
    <div>
      <button
        type="button"
        onClick={() =>
          dispatch({ type: 'OPEN_ADD_RIDE', initialGroupId: 'college-friends' })
        }
      >
        Reopen Add Ride
      </button>

      {appState.addRideModal.isOpen && (
        <AddRideModal
          key={appState.addRideModal.instanceKey}
          initialGroupId={appState.addRideModal.initialGroupId}
          groups={[...appState.groups]}
          members={MOCK_GROUP_MEMBERS}
          submitError={appState.lastError}
          onClearError={() => dispatch({ type: 'CLEAR_ERROR' })}
          onClose={() => dispatch({ type: 'CLOSE_ADD_RIDE' })}
          onConfirmRide={handleConfirmRide}
        />
      )}
    </div>
  );
}

async function fillAndAdvanceToPreview(user: ReturnType<typeof userEvent.setup>) {
  const fareInput = screen.getByLabelText(/Total fare/i);
  await user.clear(fareInput);
  await user.type(fareInput, '120');
  const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
  await user.click(within(passengersFieldset).getByRole('button', { name: /Shubham/i }));
  await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));
  await user.click(screen.getByRole('button', { name: /Review Split/i }));
}

describe('AddRideModal error visibility and lifecycle', () => {
  it('renders a visible role="alert" error when submission fails and keeps modal open until cleared', async () => {
    const user = userEvent.setup();
    render(<AddRideModalHarness failFirstSubmit />);

    await fillAndAdvanceToPreview(user);
    await user.click(screen.getByRole('button', { name: /Confirm Ride/i }));

    const alert = screen.getByRole('alert');
    expect(alert).toBeVisible();
    expect(alert).toHaveTextContent(FRIENDLY_ERROR);
    // Modal stays open on preview step
    expect(screen.getByRole('button', { name: /Confirm Ride/i })).toBeEnabled();
  });

  it('clears the error and returns to the form when clicking Back / Edit', async () => {
    const user = userEvent.setup();
    render(<AddRideModalHarness failFirstSubmit />);

    await fillAndAdvanceToPreview(user);
    await user.click(screen.getByRole('button', { name: /Confirm Ride/i }));
    expect(screen.getByRole('alert')).toBeVisible();

    await user.click(screen.getByRole('button', { name: /Back \/ Edit/i }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Review Split/i })).toBeVisible();
  });

  it('clears the previous error and closes modal on successful retry', async () => {
    const user = userEvent.setup();
    render(<AddRideModalHarness failFirstSubmit />);

    await fillAndAdvanceToPreview(user);
    await user.click(screen.getByRole('button', { name: /Confirm Ride/i }));
    expect(screen.getByRole('alert')).toBeVisible();

    // Retry submission (second attempt succeeds)
    await user.click(screen.getByRole('button', { name: /Confirm Ride/i }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm Ride/i })).not.toBeInTheDocument();
  });

  it('does not show a stale error after closing and reopening the modal', async () => {
    const user = userEvent.setup();
    render(<AddRideModalHarness failFirstSubmit />);

    await fillAndAdvanceToPreview(user);
    await user.click(screen.getByRole('button', { name: /Confirm Ride/i }));
    expect(screen.getByRole('alert')).toBeVisible();

    // Close modal via the header close button
    await user.click(screen.getByRole('button', { name: /Close modal/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Reopen modal
    await user.click(screen.getByRole('button', { name: /Reopen Add Ride/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Review Split/i })).toBeVisible();
  });

  it('supports realistic group selection flow when initialGroupId is null', async () => {
    const user = userEvent.setup();
    render(
      <AddRideModal
        initialGroupId={null}
        groups={MOCK_GROUPS}
        members={MOCK_GROUP_MEMBERS}
        submitError={null}
        onClose={() => {}}
        onConfirmRide={() => {}}
      />,
    );

    await user.click(screen.getByRole('button', { name: /College Friends/i }));
    expect(screen.getByLabelText(/Total fare/i)).toBeVisible();
  });
});
