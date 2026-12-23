// Only fixed messages shared by the job writers and the diagnostic report.
export const jobErrors = {
  localInterrupted:
    'The local engine was interrupted. Saved output recovery was checked. Retry on This PC when you are ready; generation will not restart automatically.',
  localRecovery: 'Local recovery needs attention.',
  unconfirmed:
    'The worker has not confirmed this submission. Seed will check its receipt without generating it twice.',
  localUnreachable: 'Cannot reach This PC. Check its worker card for recovery options.',
  unreachable:
    'Cannot reach the assigned worker. Reconnect it or quit the rental; no replacement worker will be rented automatically.',
  retained:
    'The output is retained on the worker. Retry saving after checking local storage or reconnecting.',
  rejected:
    'The worker rejected these settings before generation. Review the request and worker version.',
  missingReceipt:
    'The worker has no receipt for this request. Retry checks the worker and safely resubmits the original request if needed.',
  localStopped:
    'The local engine stopped without a cancellation request. The prior attempt and any output files are preserved. Retry on This PC after recovery.',
  engineNotReady:
    'The worker has a receipt, but its engine is not ready. View the worker while Seed continues checking for a result.',
  restarted:
    'The worker restarted after accepting this request, before saving a result. Automatic replay is unsafe; view the worker to reconnect or quit.',
  generationFailed:
    'The worker could not generate this output. Review the request or reconnect the worker.',
  terminated: 'Cancelled when the worker was terminated. Unsaved output may be unavailable.',
  missingWorker:
    'The assigned worker record is missing. This request will not be submitted again automatically.',
  rentalEnded:
    'The worker rental ended before this output was saved. Submit a new request to try again.',
  localRetry:
    'Local retry could not proceed. The prior attempt and any output files are preserved; check the worker before retrying.',
  recovery:
    'The worker could not confirm recovery. The original request is still reserved; check its worker before trying again.',
  notReady:
    'The worker is not idle and ready. The original request is still reserved; view its worker before retrying.',
};
