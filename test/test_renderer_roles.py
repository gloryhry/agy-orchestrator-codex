import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from renderer_patch import patch_source


NATIVE_PICKER = (
    'const E$=/-(low|medium|high|xhigh|max)$/;'
    'function choices(a,b,c){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);'
    'return a.filter(f=>!f.disabled&&!f.isCustom&&f.value!==0&&!f.coordinator&&'
    'f.modelId!==void 0&&d.has(f.modelId.replace(E$,"")))}'
)


class RendererRolesTest(unittest.TestCase):
    def test_both_roles_offer_the_same_eligible_models(self):
        script = patch_source(NATIVE_PICKER) + """
            const roles = {orchestrators: ['planner'], executors: ['executor']};
            const options = [
                {modelId: 'planner-high'}, {modelId: 'executor'}, {modelId: 'chat-only'},
                {modelId: 'agy-ext-local'}, {modelId: 'disabled', disabled: true},
                {modelId: 'custom', isCustom: true}, {modelId: 'coordinator', coordinator: true},
                {modelId: 'alias', value: 0}, {},
            ];
            const result = ['orchestrator', 'executor'].map(role =>
                choices(options, role, roles).map(option => option.modelId));
            console.log(JSON.stringify(result));
        """
        result = subprocess.check_output(["node"], input=script, text=True)
        expected = ["planner-high", "executor", "chat-only", "agy-ext-local"]
        self.assertEqual(json.loads(result), [expected, expected])
