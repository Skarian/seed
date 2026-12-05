import type {InstalledLora,WorkerClass,WorkerState} from './pool.js';
import type {EnginePhase} from './generation-progress.js';

export const LOCAL_MODEL_IDLE_MINUTES=20;

export type LocalWorkerState=WorkerState|'sleeping'|'disabled'|'recovering';
/** Why Seed PC needs the owner. A failed style download names the style it could not get. */
export type LocalIssue={code:'local_adapter_failed'|'local_runtime_failed'|'local_stop_pending';message:string;retryable:boolean;style?:string};
export type LocalWorkerView={
  executor:'local';id:string;enabled:boolean;paused:boolean;state:LocalWorkerState;
  gpu:string;vram_gb:number;worker_class:WorkerClass;workflows:string[];
  current_job_id?:string;current_activity?:string;current_phase?:EnginePhase;session_id?:string;
  adapter_download?:{phase:string;bytes_done:number;bytes_total:number};
  installed_loras:InstalledLora[];ready:boolean;created_at:string;ready_at?:string;
  quit_mode?:'finish'|'now';issue?:LocalIssue;
  idle_deadline?:string;runtime_revision:string;
};
export type ExecutionTarget='auto'|'local'|'cloud';
