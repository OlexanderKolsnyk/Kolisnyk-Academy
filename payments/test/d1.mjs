import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
export class LocalD1 {
  constructor() { this.sqlite=new DatabaseSync(':memory:');this.sqlite.exec(readFileSync(new URL('../migrations/0001_payments.sql',import.meta.url),'utf8'));this.failBatch=false; }
  prepare(sql) {
    const self=this;
    return {sql,args:[],bind(...args){this.args=args;return this;},
      async first(){return self.sqlite.prepare(sql).get(...this.args)||null;},
      async all(){return {results:self.sqlite.prepare(sql).all(...this.args)};},
      async run(){const result=self.sqlite.prepare(sql).run(...this.args);return {success:true,meta:{changes:Number(result.changes)}};}};
  }
  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const results=statements.map((statement,i)=>{
        const result=this.sqlite.prepare(statement.sql).run(...statement.args);
        // Inject failure after a real write, verifying complete transaction rollback.
        if(this.failBatch && i===0)throw new Error('simulated D1 failure');
        return {success:true,meta:{changes:Number(result.changes)}};
      });
      this.sqlite.exec('COMMIT');return results;
    }catch(error){this.sqlite.exec('ROLLBACK');throw error;}
  }
  close(){this.sqlite.close();}
}
