// UI extensions of the tools pack: browser downloads for the VAT and Flow Map export buttons. Imported from src/ui/panes/extra.ts.
import { toolHooks } from '../../tools/common.ts';
import { download } from '../dom.ts';

toolHooks.download = (name, data, type = 'application/octet-stream') =>
  download(name, typeof data === 'string' ? data : new Blob([data as Uint8Array<ArrayBuffer>], { type }), type);
