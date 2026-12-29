"""Run with python contracts/installed-agent/test.py (jsonschema 4)."""
import json
from pathlib import Path
from jsonschema import Draft202012Validator

schema = json.loads((Path(__file__).parent / 'v1/agent-manifest.schema.json').read_text())
Draft202012Validator.check_schema(schema)
check = Draft202012Validator(schema)
tool = dict(name='diy.plan', description='Plan', params=dict(type='object', properties={}), examples=[], effect='read')
agent = dict(id='diy', name='DIY', version='1.0.0', intentTags=['home project'], tools=[tool],
             askFirst=[], settings={}, secretRefs=[], storage=dict(engine='sqlite', migrations=['projects']),
             schedules=[dict(cron='0 9 * * *', prompt='Review')], surfaces=['project-plan'])
check.validate(agent)
check.validate({**agent, 'intentTags': ['הוצאות', 'תיק השקעות', 'עובר-ושב', 'etf ישראלי', 'א' * 80]})
for tag in ['הוֹצאות', 'הוצאות ', 'תיק  השקעות', 'תיק־השקעות', 'расходы', 'Home', 'א' * 81]:
    assert not check.is_valid({**agent, 'intentTags': [tag]}), tag
for bad in [dict(id='הוצאות'), dict(tools=[dict(tool, name='diy.הוצאות')]), dict(surfaces=['הוצאות']),
            dict(id='../escape'), dict(tools=[dict(tool, effect='exec')]),
            dict(secretRefs=[dict(type='env', name='KEY', value='FAKE-key-not-real')]),
            dict(storage=dict(engine='sqlite', migrations=['DROP TABLE x']))]:
    assert not check.is_valid({**agent, **bad})
