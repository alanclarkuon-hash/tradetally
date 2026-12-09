// The fork deliberately requires an external private env_file instead of
// optional .env files inside source checkouts. All keys flow through env_file.
const fs=require('fs'),path=require('path');
const root=path.resolve(__dirname,'../../..');
test.each([['compose.test.yaml','TRADETALLY_TEST_ENV_FILE'],['compose.local.yaml','TRADETALLY_PRODUCTION_ENV_FILE']])('%s requires the private environment and dedicated runtime volumes',(file,key)=>{
 const source=fs.readFileSync(path.join(root,file),'utf8');
 expect(source).toContain('env_file: ${'+key+':?');
 expect(source).toContain('app_logs:/app/backend/src/logs');
 expect(source).toContain('app_data:/app/backend/src/data');
 expect(source).not.toMatch(/env_file:\s*\.env/);
});
