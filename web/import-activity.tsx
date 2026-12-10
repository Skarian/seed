import React from 'react';
import type { ImportState, LoraImportActivity } from '../shared/contracts/loras.js';
import { loraWorkflowLabels } from '../shared/loras.js';
import './import-activity.css';

const labels: Record<ImportState, string> = {
  ready: 'Ready',
  failed: 'Needs attention',
};
export function ImportActivity({ job }: { job: LoraImportActivity }) {
  return (
    <section className="import-activity" aria-label={'LoRA import: ' + job.name}>
      <div className="job-list-heading">
        <h3>
          {job.name} <small>{job.version}</small>
        </h3>
        <span className={'activity-state' + (job.state === 'failed' ? ' needs-attention' : '')}>
          {labels[job.state]}
        </span>
      </div>
      <small>LoRA import · {new Date(job.created_at).toLocaleString()}</small>
      <div className="import-activity-files">
        {job.files.map((file, index) => (
          <div key={index}>
            <div className="import-file-heading">
              <strong>{file.name}</strong>
              <span>{labels[file.state]}</span>
            </div>
            <small>{loraWorkflowLabels[file.route]}</small>
          </div>
        ))}
      </div>
      {job.error && <p role="alert">{job.error}</p>}
    </section>
  );
}
