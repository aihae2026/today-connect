// Restore to a new DB only. Never replaces a running original.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createDecipheriv } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
export async function restoreSnapshot(snapshot, config, destination) {
  const archive = JSON.parse(await fs.readFile(snapshot,'utf8'));
  if (archive.v !== 1 || archive.institution !== config.institution) throw new Error('백업 기관이 다릅니다.');
  const decipher = createDecipheriv('aes-256-gcm',Buffer.from(config.backupKey,'base64'),Buffer.from(archive.iv,'base64'));
  decipher.setAAD(Buffer.from(`tc-backup-v1:${config.institution}`));
  decipher.setAuthTag(Buffer.from(archive.tag,'base64'));
  const plaintext=Buffer.concat([decipher.update(Buffer.from(archive.ciphertext,'base64')),decipher.final()]);
  await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
  await fs.writeFile(destination,plaintext,{flag:'wx',mode:0o600});
  let db;
  try {
    db=new DatabaseSync(destination,{readOnly:true});
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length || db.prepare("SELECT value FROM meta WHERE key='institution'").get()?.value !== config.institution) throw new Error('백업 검증 실패');
  } catch(e) { db?.close(); db=null; await fs.rm(destination,{force:true}); throw e; }
  finally {db?.close();}
  return destination;
}
