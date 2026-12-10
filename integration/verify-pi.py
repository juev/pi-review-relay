"""Exercise real Pi RPC and SDK sessions against local scripted provider routes."""
import http.server
import json
import os
import pathlib
import queue
import re
import subprocess
import tempfile
import threading

RUNTIME = pathlib.Path(os.environ['PI_RUNTIME'])
PLUGIN = pathlib.Path(__file__).resolve().parent.parent
ROLES = dict(zip(('planner', 'orchestrator', 'worker', 'fixer', 'reviewer'), (
    ('planning', 'astra-test'), ('routing', 'sol-route'), ('building', 'flash-test'),
    ('fixing', 'flash-fix'), ('reviewing', 'sol-review'),
)))
MARKERS = ('FIXTURE_WORKER_TRANSCRIPT', 'FIXTURE_FIXER_TRANSCRIPT', 'FIXTURE_RAW_CHECK_LOG')


class AiFixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        try:
            delta = self.server.reply(self.path, req)
        except (AssertionError, KeyError, ValueError) as exc:
            self.server.errors.append(repr(exc))
            delta = {'content': 'Fixture assertion failed'}
        def chunk(body, finish=None):
            return {'id': 'chat-fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': req['model'],
                    'choices': [{'index': 0, 'delta': body, 'finish_reason': finish}]}
        finish = 'tool_calls' if 'tool_calls' in delta else 'stop'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for frame in (chunk({'role': 'assistant', **delta}), chunk({}, finish)):
            self.wfile.write(('data: ' + json.dumps(frame) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


def scenario(mode):
    seen = []; reviews = []; writes = set()
    def reply(path, req):
        model = req['model']; history = json.dumps(req['messages']); seen.append((path, model))
        tools = {x['function']['name'] for x in req.get('tools', [])}
        def answer(obj):
            return {'content': json.dumps(obj)}
        if model == 'astra-test':
            assert tools <= {'read', 'grep', 'find', 'ls'}, tools
            return answer({'steps':[{'id':'S1','title':'Set expected output','scope':'fixture.txt',
                                    'acceptance':['fixture.txt contains correct followed by a newline']}]})
        if model == 'sol-route':
            assert not tools and 'diff --git' not in history and not any(m in history for m in MARKERS)
            repair = 'Open blockers' in history
            assert not repair or mode == 'repair'
            directive = {'action':'proceed','objective':'Repair exact output' if repair else 'Implement exact output',
                         'approach':['Replace fixture value'],'guardrails':['Do not edit another file'],
                         'verification':['Read the newline-terminated value']}
            if repair:
                directive['findingIds'] = ['F1']
            return answer(directive)
        if model in ('flash-test', 'flash-fix'):
            assert 'write' in tools and not {'bash', 'powershell'} & tools, tools
            if model not in writes:
                assert MARKERS[0] not in history
                assert ('Repair exact output' if model == 'flash-fix' else 'Implement exact output') in history
                assert 'fixture.txt contains correct followed by a newline' in history
                assert re.search(r'Current working tree ID \(exact\): [a-f0-9]{40,64}', history)
                writes.add(model)
                args = {'path':'fixture.txt','content':'correct\n' if model=='flash-fix' or mode=='advisory' else 'defective\n'}
                return {'tool_calls':[{'index':0,'id':'call_'+model,'type':'function',
                                       'function':{'name':'write','arguments':json.dumps(args)}}]}
            return {'content':MARKERS[model=='flash-fix']}
        if model == 'sol-review':
            assert tools <= {'read', 'grep', 'find', 'ls'}, tools
            assert not any(m in history for m in MARKERS)
            assert 'diff --git a/fixture.txt b/fixture.txt' in history
            assert 'one deliberate regression' not in history  # prior review result is not in this context
            first = not reviews
            reviews.append(history)
            assert ('+defective' if first and mode != 'advisory' else '+correct') in history
            if first and mode == 'repair':
                return answer({'verdict':'changes_requested','findings':[{'severity':'blocking','file':'fixture.txt',
                               'summary':'one deliberate regression','instruction':'Restore correct output'}]})
            return answer({'verdict':'approve','findings':[{'severity':s,'file':'fixture.txt','summary':'Optional '+s}
                            for s in ('minor','nit')]})
        raise ValueError('unexpected model '+model)

    with tempfile.TemporaryDirectory() as td, http.server.ThreadingHTTPServer(('127.0.0.1',0), AiFixture) as ai:
        ai.reply = reply; ai.errors = []
        th = threading.Thread(target=ai.serve_forever, daemon=True); th.start()
        try:
            root = pathlib.Path(td); project = root/'project'; project.mkdir(); (project/'.pi').mkdir()
            home = root/'home'; home.mkdir(); agent = root/'agent'; agent.mkdir()
            env = {k:os.environ[k] for k in ('PATH','LANG','TMPDIR') if k in os.environ}
            env.update(HOME=str(home), XDG_CONFIG_HOME=str(home/'config'), XDG_CACHE_HOME=str(home/'cache'),
                       GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
            (project/'fixture.txt').write_text('original\n')
            providers = {p:{'api':'openai-completions','baseUrl':f'http://127.0.0.1:{ai.server_port}/{p}/v1',
                            'apiKey':'local-fixture','models':[{'id':m}]} for p,m in ROLES.values()}
            (agent/'models.json').write_text(json.dumps({'providers':providers}))
            options = {'roles':{r:{'provider':p,'model':m} for r,(p,m) in ROLES.items()},
                       'maxFixRounds':0 if mode=='check' else 2,
                       'checks':[{'name':'acceptance','command':"printf 'FIXTURE_RAW_CHECK_LOG\\n'; " + ('false' if mode=='check' else 'test -s fixture.txt')}]}
            (project/'.pi/review-relay.json').write_text(json.dumps(options))
            def git(*args):
                return subprocess.check_output(['git',*args], cwd=project, env=env,text=True,stderr=subprocess.DEVNULL).strip()
            git('init','-b','main'); git('add','.'); git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','Initial')
            base = git('rev-parse','HEAD')
            manifest = json.loads((PLUGIN/'package.json').read_text())
            ext = PLUGIN/manifest['pi']['extensions'][0]
            cmd = [RUNTIME/'node_modules/.bin/pi','--mode','rpc','--no-session','--offline','--approve',
                   '--no-extensions','--no-tools','--no-context-files','--agent-dir',agent,
                   '--model','planning/astra-test','-e',ext]
            with (root/'stderr.log').open('w+') as err:
                proc = subprocess.Popen(cmd,cwd=project,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=err)
                log = []
                events = queue.Queue()
                def read():
                    for raw in proc.stdout:
                        events.put(json.loads(raw))
                    events.put(None)
                threading.Thread(target=read,daemon=True).start()
                def request(ident, **data):
                    proc.stdin.write((json.dumps({'id':ident,**data})+'\n').encode()); proc.stdin.flush()
                    while True:
                        event = events.get(timeout=35)
                        if event is None: raise RuntimeError('Pi RPC exited early')
                        log.append(event)
                        if event.get('type')=='response' and event.get('id')==ident:
                            assert event['success'], event
                            return event.get('data',{})
                def receipt_text():
                    return '\n'.join(e.get('message','') for e in log if e.get('type')=='extension_ui_request' and e.get('method')=='notify')
                try:
                    assert request('plan',type='prompt',message='/relay-plan Make fixture.txt contain correct plus a newline')['disposition']=='handled'
                    assert (project/'fixture.txt').read_text()=='original\n'
                    plan_id = re.search(r'/relay-run\s+([a-f0-9]{12})', receipt_text())
                    assert plan_id is not None, receipt_text()
                    assert request('reject',type='prompt',message='/relay-run bad-approval')['disposition']=='handled'
                    assert (project/'fixture.txt').read_text()=='original\n'
                    assert request('run',type='prompt',message='/relay-run '+plan_id[1])['disposition']=='handled'
                    messages = request('messages',type='get_messages')
                    assert all(m not in json.dumps(messages) and m not in receipt_text() for m in MARKERS)
                    assert not ai.errors, ai.errors
                    assert len(reviews)==(2 if mode=='repair' else 1), seen
                    assert set(seen)=={('/'+p+'/v1/chat/completions',m) for role,(p,m) in ROLES.items() if role!='fixer' or mode=='repair'}, seen
                    receipt = receipt_text()
                    if mode == 'check':
                        assert 'fix_exhausted' in receipt and 'relay: approved' not in receipt, receipt
                    else:
                        assert all(s in receipt for s in ('relay: approved','Optional minor','Optional nit')), receipt
                    assert (project/'fixture.txt').read_text()==('defective\n' if mode=='check' else 'correct\n')
                    assert git('rev-parse','HEAD')==base and git('status','--porcelain')==' M fixture.txt'.strip()
                    print('PASS', {'advisory':'advisory success','repair':'blocking repair','check':'mandatory-check gate'}[mode])
                except Exception:
                    err.seek(0); print(err.read()); print(log[-10:]); raise
                finally:
                    proc.stdin.close()
                    try: proc.wait(timeout=8)
                    except subprocess.TimeoutExpired: proc.kill(); proc.wait()
        finally:
            ai.shutdown(); th.join()


if __name__ == '__main__':
    for mode in ('advisory','repair','check'):
        scenario(mode)
