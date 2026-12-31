import copy,sys,yaml
from pathlib import Path
def load(path):
    return yaml.load(Path(path).read_text(), Loader=yaml.BaseLoader)
head='1deecdad4e56e182d9b60a9e27b724664510d533'
tree='7fbb2124aff6ba4eb86d617f15872a758cf25e00'
ci=load('.github/workflows/ci.yml')
draft=load('.github/workflows/exact-deployed-hotfix-build-review.yml')
def verify(d):
    assert d['on']=={'workflow_dispatch':''}
    assert d['permissions']=={'contents':'read'}
    assert d['concurrency']['cancel-in-progress']=='false'
    expected=['typecheck','test-shard','d080_evidence','test','database-seams','build']
    for key in expected:
        baseline=copy.deepcopy(ci['jobs'][key])
        candidate=copy.deepcopy(d['jobs'][key])
        if key!='test':
            assert candidate.pop('needs')=='verify-source'
        if key=='build':
            assert baseline.pop('if')=="github.event_name == 'pull_request'"
        steps=[]
        for step in candidate['steps']:
            if step.get('name')=='Require exact reviewed checkout':
                assert head in step['run'] and tree in step['run']
                continue
            if step.get('uses')=='actions/checkout@v4':
                assert step.pop('with')=={'ref':head,'persist-credentials':'false','fetch-depth':'0'}
                old=next(s for s in baseline['steps'] if s.get('uses')=='actions/checkout@v4')
                if 'with'in old:step['with']=old['with']
            steps.append(step)
        candidate['steps']=steps
        assert candidate==baseline,key
    assert set(d['jobs'])==set(expected+['verify-source','owned-raw-toast-proof','build-exact-images-without-publication'])
    assert d['jobs']['verify-source']['if']=="github.ref == 'refs/heads/main'"
    assert set(d['jobs']['build-exact-images-without-publication']['needs'])=={'verify-source','typecheck','test','database-seams','build','owned-raw-toast-proof'}
    for job in d['jobs'].values():
        assert 'permissions' not in job and 'environment' not in job
        for step in job['steps']:
            assert 'secrets.' not in str(step)
            assert 'login-action' not in str(step)
            if 'checkout@' in step.get('uses',''):
                assert step['with']=={'ref':head,'persist-credentials':'false','fetch-depth':'0'}
            if step.get('uses')=='docker/build-push-action@v6':
                assert step['with']['push']=='false'
                assert head in step['with']['build-args']
    assert d['jobs']['owned-raw-toast-proof']['needs']=='verify-source'
    assert 'ADSECUTE_CAPACITY_REUSE_OWNED_PG=1' in d['jobs']['owned-raw-toast-proof']['steps'][-1]['run']
verify(draft)
for mutate in [
    lambda d:d['jobs']['test-shard']['steps'].pop(),
    lambda d:d['jobs']['test']['needs'].pop(),
    lambda d:d['jobs']['database-seams']['steps'][-1].update(run='echo bypass'),
    lambda d:d['jobs']['build-exact-images-without-publication']['needs'].remove('database-seams'),
    lambda d:d['jobs']['build-exact-images-without-publication']['steps'][-2]['with'].update(push='true'),
    lambda d:d['jobs']['verify-source'].update(ifs='true') or d['jobs']['verify-source'].update(**{'if':'true'}),
    lambda d:d['jobs']['typecheck']['steps'][0]['with'].update(ref='main'),
    lambda d:d.update(permissions={'contents':'read','packages':'write'}),
]:
    changed=copy.deepcopy(draft);mutate(changed)
    try:verify(changed)
    except AssertionError:pass
    else:raise AssertionError('mutation accepted')
print('PASS: six canonical gate objects exact after only explicit checkout/dispatch dependency transformations; eight adversarial mutations refused; no package write, publish, deploy or secrets.')
