"""Standalone unit tests for POS Closing Shift consolidation prereq validation and error preservation."""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import types
import unittest
from unittest.mock import Mock, patch

REPO_ROOT = pathlib.Path(__file__).resolve().parents[4]
INVOICES_PATH = (
    REPO_ROOT
    / "posawesome"
    / "posawesome"
    / "doctype"
    / "pos_closing_shift"
    / "closing_processing"
    / "invoices.py"
)


class _ValidationError(Exception):
    pass


class _DoesNotExistError(Exception):
    pass


class _AttrDict(dict):
    def __getattr__(self, key):
        try:
            return self[key]
        except KeyError as exc:
            raise AttributeError(key) from exc

    def __setattr__(self, key, value):
        self[key] = value


def _load_invoices_module():
    frappe_mod = types.ModuleType("frappe")
    frappe_mod._ = lambda text: text
    frappe_mod.DoesNotExistError = _DoesNotExistError
    frappe_mod.ValidationError = _ValidationError
    frappe_mod._dict = lambda d=None, **kw: _AttrDict(d or {}, **kw)
    frappe_mod.local = types.SimpleNamespace(message_log=[])
    frappe_mod.message_log = frappe_mod.local.message_log

    def _throw(msg, exc=None, title=None):
        frappe_mod.local.message_log.append({"message": msg, "title": title})
        raise (exc or _ValidationError)(msg)

    def _msgprint(msg, title=None, indicator=None, **kwargs):
        frappe_mod.local.message_log.append(
            {"message": msg, "title": title, "indicator": indicator}
        )

    frappe_mod.throw = _throw
    frappe_mod.msgprint = _msgprint
    frappe_mod.log_error = Mock()
    frappe_mod.db = types.SimpleNamespace(
        get_value=Mock(),
        has_column=Mock(return_value=True),
        set_value=Mock(),
        exists=Mock(return_value=False),
        sql=Mock(return_value=[]),
    )
    frappe_mod.get_all = Mock(return_value=[])
    frappe_mod.get_doc = Mock()
    frappe_mod.delete_doc = Mock()
    frappe_mod.utils = types.SimpleNamespace(
        nowdate=lambda: "2026-12-15",
        getdate=lambda value=None: str(value or "2026-12-15")[:10],
        cint=lambda value: int(value or 0),
    )

    erpnext_merge = types.ModuleType(
        "erpnext.accounts.doctype.pos_invoice_merge_log.pos_invoice_merge_log"
    )
    erpnext_merge.consolidate_pos_invoices = Mock()

    injected = {
        "frappe": frappe_mod,
        "frappe.utils": frappe_mod.utils,
        "erpnext": types.ModuleType("erpnext"),
        "erpnext.accounts": types.ModuleType("erpnext.accounts"),
        "erpnext.accounts.doctype": types.ModuleType("erpnext.accounts.doctype"),
        "erpnext.accounts.doctype.pos_invoice_merge_log": types.ModuleType(
            "erpnext.accounts.doctype.pos_invoice_merge_log"
        ),
        "erpnext.accounts.doctype.pos_invoice_merge_log.pos_invoice_merge_log": erpnext_merge,
    }
    previous = {k: sys.modules.get(k) for k in injected}
    sys.modules.update(injected)
    try:
        spec = importlib.util.spec_from_file_location("posa_closing_invoices_under_test", INVOICES_PATH)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod, frappe_mod, erpnext_merge
    finally:
        for k, old in previous.items():
            if old is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = old


class TestClosingShiftConsolidationErrors(unittest.TestCase):
    def test_validate_prereqs_blocks_disabled_and_end_of_life_items_in_one_message(self):
        mod, frappe_mod, _ = _load_invoices_module()
        self.assertTrue(
            hasattr(mod, "validate_closing_shift_consolidation_prereqs"),
            "validate_closing_shift_consolidation_prereqs must exist to fail fast before submit",
        )
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            posting_date="2026-12-15",
            pos_transactions=[
                _AttrDict(pos_invoice="ACC-PSINV-2026-03991"),
                _AttrDict(pos_invoice="ACC-PSINV-2026-04030"),
            ],
        )
        frappe_mod.db.get_value.return_value = 1

        def _fake_sql(query, params=None, as_dict=False):
            q = query.lower()
            if "tabpos invoice item" in q:
                return [
                    _AttrDict(
                        item_code="JB-000268",
                        item_name="Apples red",
                        disabled=1,
                        end_of_life="2099-12-31",
                    ),
                    _AttrDict(
                        item_code="JB-000127",
                        item_name="yojus 150mls",
                        disabled=1,
                        end_of_life="2099-12-31",
                    ),
                    _AttrDict(
                        item_code="JB-000999",
                        item_name="Retired Soda",
                        disabled=0,
                        end_of_life="2026-12-14",
                    ),
                ]
            if "tabcustomer" in q:
                return []
            return []

        frappe_mod.db.sql.side_effect = _fake_sql

        with self.assertRaises(_ValidationError) as ctx:
            mod.validate_closing_shift_consolidation_prereqs(closing_shift)

        msg = str(ctx.exception)
        self.assertIn("JB-000268", msg)
        self.assertIn("Apples red", msg)
        self.assertIn("JB-000127", msg)
        self.assertIn("yojus 150mls", msg)
        self.assertIn("JB-000999", msg)
        self.assertTrue(frappe_mod.local.message_log, "Validation failure must populate message_log")

    def test_validate_prereqs_blocks_disabled_customer(self):
        mod, frappe_mod, _ = _load_invoices_module()
        self.assertTrue(hasattr(mod, "validate_closing_shift_consolidation_prereqs"))
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            posting_date="2026-12-15",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-04001")],
        )
        frappe_mod.db.get_value.return_value = 1

        def _fake_sql(query, params=None, as_dict=False):
            q = query.lower()
            if "tabpos invoice item" in q:
                return []
            if "tabcustomer" in q:
                return [_AttrDict(customer="Walk-in Customer", customer_name="Walk-in Customer")]
            return []

        frappe_mod.db.sql.side_effect = _fake_sql

        with self.assertRaises(_ValidationError) as ctx:
            mod.validate_closing_shift_consolidation_prereqs(closing_shift)

        self.assertIn("Walk-in Customer", str(ctx.exception))

    def test_validate_prereqs_skips_when_sales_invoice_mode_or_no_pos_invoices(self):
        mod, frappe_mod, _ = _load_invoices_module()
        self.assertTrue(hasattr(mod, "validate_closing_shift_consolidation_prereqs"))
        closing_shift = _AttrDict(
            pos_profile="DIRECT SI POS",
            posting_date="2026-12-15",
            pos_transactions=[_AttrDict(sales_invoice="ACC-SINV-0001")],
        )
        frappe_mod.db.get_value.return_value = 0

        mod.validate_closing_shift_consolidation_prereqs(closing_shift)
        frappe_mod.db.sql.assert_not_called()

    def test_consolidate_restores_message_log_when_erpnext_pops_error_message(self):
        mod, frappe_mod, erpnext_merge = _load_invoices_module()
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-03991")],
        )
        frappe_mod.db.get_value.side_effect = [
            1,
            {
                "pos_invoice": "ACC-PSINV-2026-03991",
                "customer": "Walk-in Customer",
                "is_return": 0,
                "return_against": None,
                "currency": "UGX",
            },
        ]

        def _erpnext_pop_and_raise(pos_invoices=None):
            # Reproduce erpnext pos_invoice_merge_log.py:679 popping message_log when closing_entry=None
            frappe_mod.local.message_log.clear()
            raise _ValidationError("Item JB-000268 is disabled")

        erpnext_merge.consolidate_pos_invoices.side_effect = _erpnext_pop_and_raise

        with self.assertRaises(_ValidationError) as ctx:
            mod.consolidate_closing_shift_invoices(closing_shift)

        self.assertIn("Item JB-000268 is disabled", str(ctx.exception))
        self.assertTrue(
            frappe_mod.local.message_log,
            "consolidate_closing_shift_invoices must restore message_log after ERPNext pops it",
        )
        self.assertIn("Item JB-000268 is disabled", frappe_mod.local.message_log[-1]["message"])

    def test_validate_prereqs_allows_active_items_with_future_end_of_life(self):
        mod, frappe_mod, _ = _load_invoices_module()
        self.assertTrue(hasattr(mod, "validate_closing_shift_consolidation_prereqs"))
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            posting_date="2026-12-15",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-04010")],
        )
        frappe_mod.db.get_value.return_value = 1
        frappe_mod.db.sql.return_value = []

        # Must not raise when no disabled/expired items or disabled customers exist
        mod.validate_closing_shift_consolidation_prereqs(closing_shift)
        self.assertEqual(frappe_mod.db.sql.call_count, 2)

    def test_pos_closing_shift_validate_invokes_consolidation_prereqs(self):
        closing_shift_path = (
            REPO_ROOT
            / "posawesome"
            / "posawesome"
            / "doctype"
            / "pos_closing_shift"
            / "pos_closing_shift.py"
        )
        closing_shift_src = closing_shift_path.read_text(encoding="utf-8")
        self.assertIn(
            "def before_submit(self):",
            closing_shift_src,
            "POSClosingShift must define before_submit() for consolidation prereq checks",
        )
        self.assertIn(
            "validate_closing_shift_consolidation_prereqs(self)",
            closing_shift_src.split("def before_submit(self):", 1)[1].split("def on_submit(self):", 1)[0],
            "POSClosingShift.before_submit() must invoke validate_closing_shift_consolidation_prereqs(self)",
        )
        self.assertNotIn(
            "validate_closing_shift_consolidation_prereqs(self)",
            closing_shift_src.split("def validate(self):", 1)[1].split("def update_payment_reconciliation", 1)[0],
            "POSClosingShift.validate() must not block draft saves or double-run consolidation prereqs",
        )

    def test_validate_prereqs_checks_end_of_life_against_today_not_backdated_posting_date(self):
        mod, frappe_mod, _ = _load_invoices_module()
        frappe_mod.utils.nowdate = lambda: "2026-12-15"
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            posting_date="2026-12-10",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-04010")],
        )
        frappe_mod.db.get_value.return_value = 1
        frappe_mod.db.sql.return_value = []

        mod.validate_closing_shift_consolidation_prereqs(closing_shift)

        first_call_params = frappe_mod.db.sql.call_args_list[0].args[1]
        self.assertEqual(
            first_call_params["posting_date"],
            "2026-12-15",
            "end_of_life check must compare against today (nowdate), matching ERPNext validate_end_of_life",
        )

    def test_consolidate_does_not_relabel_non_validation_errors(self):
        mod, frappe_mod, erpnext_merge = _load_invoices_module()
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-03991")],
        )
        frappe_mod.db.get_value.side_effect = [
            1,
            {
                "pos_invoice": "ACC-PSINV-2026-03991",
                "customer": "Walk-in Customer",
                "is_return": 0,
                "return_against": None,
                "currency": "UGX",
            },
        ]

        def _raise_type_error(pos_invoices=None):
            frappe_mod.local.message_log.clear()
            raise TypeError("'NoneType' object is not subscriptable")

        erpnext_merge.consolidate_pos_invoices.side_effect = _raise_type_error

        with self.assertRaises(TypeError):
            mod.consolidate_closing_shift_invoices(closing_shift)

        self.assertEqual(
            frappe_mod.local.message_log,
            [],
            "Non-ValidationError faults must not be converted to user-facing message_log entries",
        )

    def test_consolidate_restores_validation_message_even_when_earlier_warning_exists_in_log(self):
        mod, frappe_mod, erpnext_merge = _load_invoices_module()
        closing_shift = _AttrDict(
            pos_profile="REWARD ESSENTIALS POS",
            pos_transactions=[_AttrDict(pos_invoice="ACC-PSINV-2026-03991")],
        )
        frappe_mod.db.get_value.side_effect = [
            1,
            {
                "pos_invoice": "ACC-PSINV-2026-03991",
                "customer": "Walk-in Customer",
                "is_return": 0,
                "return_against": None,
                "currency": "UGX",
            },
        ]

        def _raise_with_prior_warning(pos_invoices=None):
            # Earlier non-blocking notice stays in message_log while ERPNext pops only the last entry
            frappe_mod.local.message_log[:] = [{"message": "Rounding adjustment applied"}]
            raise _ValidationError("Item JB-000268 is disabled")

        erpnext_merge.consolidate_pos_invoices.side_effect = _raise_with_prior_warning

        with self.assertRaises(_ValidationError) as ctx:
            mod.consolidate_closing_shift_invoices(closing_shift)

        self.assertIn("Item JB-000268 is disabled", str(ctx.exception))
        messages = [entry.get("message", "") for entry in frappe_mod.local.message_log]
        self.assertTrue(
            any("Item JB-000268 is disabled" in m for m in messages),
            f"Expected validation detail restored alongside prior warning, got: {messages}",
        )


if __name__ == "__main__":
    unittest.main()
