# SPDX-License-Identifier: AGPL-3.0-or-later
import unittest
from types import SimpleNamespace

from astrbot.core.star.filter.command import CommandFilter
from astrbot.core.star.filter.command_group import CommandGroupFilter
from astrbot.core.star.filter.permission import PermissionType, PermissionTypeFilter
from astrbot.core.star.filter.regex import RegexFilter
from native_command_discovery import declarations, select_command
from test_native_model_response import RawEvent


class Event(RawEvent):
    is_at_or_wake_command=True
    @property
    def message_str(self): return self.text
    def get_message_str(self): return self.message_str
    def is_admin(self): return self.role=='admin'
    def get_extra(self,key,default=None): return self._extras.get(key,default)


def entry(name,*filters):
    return SimpleNamespace(event_filters=filters), SimpleNamespace(name=name,plugin_id='fixture/'+name,activated=True,
        reserved=False,star_cls=object(),support_platforms=['aiocqhttp'])


def literal(name,**parameters):
    rule=CommandFilter(name,alias={'alias-'+name})
    rule.handler_params=parameters
    return rule


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.event=Event('20111')

    def match(self,message,entries,config=None,*,native=True):
        self.event.text=message
        return select_command(self.event,config or {'plugin_set':['*']},*declarations(entries),native=native,recheck=lambda *_:True)

    def test_only_active_same_name_candidates_can_conflict(self):
        a=entry('unlisted_a',literal('status',value=int))
        b=entry('unlisted_b',literal('status',value=int),PermissionTypeFilter(PermissionType.ADMIN))
        result=self.match('status 3',[a,b])
        self.assertEqual(result.state,'matched')
        self.assertIs(result.owner,a[1])
        self.assertEqual(result.params,{'value':3})
        self.assertNotIn('parsed_params',self.event._extras)
        self.event.role='admin'
        self.assertEqual(self.match('status 3',[a,b]).state,'conflict')
        self.assertIs(self.match('alias-status 3',[a,b],{'plugin_set':['*'],'disabled_plugins':['unlisted_a']}).owner,b[1])
        self.assertEqual(self.match('status invalid',[a]).state,'argument_error')

    def test_longest_active_alias_then_native_regex_only(self):
        short=entry('a',literal('tools'))
        long=entry('b',literal('tools status'))
        regex=entry('reg',RegexFilter(r'^hi-\d+$'))
        self.assertIs(self.match('tools status',[short,long,regex]).owner,long[1])
        self.assertEqual(self.match('hi-12',[regex],native=False).state,'no_match')
        self.assertIs(self.match('hi-12',[regex]).owner,regex[1])
        self.assertEqual(self.match('hi-12 hello',[regex]).state,'no_match')

    def test_original_group_help_never_runs_the_group_handler(self):
        group=CommandGroupFilter('root',alias={'alias-root'})
        child=CommandFilter('leaf',parent_command_names=group.get_complete_command_names(),
            handler_md=SimpleNamespace(handler=lambda self,event:None,desc='fixture leaf'))
        group.add_sub_command_filter(child)
        selected=self.match('alias-root',[entry('tree',group),entry('leaf',child)])
        self.assertEqual(selected.state,'help')
        self.assertIn('leaf',selected.text)
        self.assertEqual(self.match('alias-root leaf',[entry('tree',group),entry('leaf',child)]).state,'matched')


if __name__=='__main__':
    unittest.main()
