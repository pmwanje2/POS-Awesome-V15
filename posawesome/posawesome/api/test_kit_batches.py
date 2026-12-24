"""A kit (product bundle) with a batch-tracked component must be sellable."""

import importlib.util
import pathlib
import sys
import types
import unittest
from unittest.mock import patch

API_PATH = pathlib.Path(__file__).resolve().parent
PACKAGE = "posawesome.posawesome.api"
BATCH_MODULE = "erpnext.stock.doctype.batch.batch"


class Row(dict):
    __getattr__ = dict.get
    __setattr__ = dict.__setitem__
    meta = types.SimpleNamespace(has_field=lambda _fieldname: True)

    def precision(self, _fieldname):
        return 3


def _module(name, **attributes):
    module = types.ModuleType(name)
    vars(module).update(attributes)
    return module


def _throw(message):
    raise ValueError(message)


def _flt(value, precision=None):
    return round(float(value or 0), 9 if precision is None else precision)


def _load_utilities(stock):
    """Load the real module. `stock` lists `(batch, quantity)` in the order they are to be sold."""

    def has_batch_no(_doctype, name, _fieldname):
        return int(name != "PLAIN-ITEM")

    frappe = _module(
        "frappe",
        _=lambda text: text,
        whitelist=lambda *_args, **_kwargs: lambda function: function,
        throw=_throw,
        get_cached_value=has_batch_no,
        db=types.SimpleNamespace(get_value=has_batch_no),
    )
    frappe.utils = _module(
        "frappe.utils",
        cstr=str,
        cint=int,
        flt=_flt,
        add_to_date=None,
        get_datetime=None,
    )

    def get_batch_qty(batch_no=None, warehouse=None, item_code=None, posting_date=None, posting_time=None):
        if batch_no:
            return dict(stock).get(batch_no, 0)
        return [Row(batch_no=name, qty=qty, warehouse=warehouse) for name, qty in stock]

    # The signatures of ERPNext 15 and later.
    batch = _module(BATCH_MODULE, get_batch_qty=get_batch_qty, get_batch_no=lambda bundle_id: {})
    api_utils = _module(f"{PACKAGE}.utils", get_item_groups=None, fetch_sales_person_names=None)
    stubs = {
        "frappe": frappe,
        "frappe.utils": frappe.utils,
        "posawesome": _module("posawesome", __version__="0", __path__=[]),
        "posawesome.utils": _module("posawesome.utils", get_build_version=None),
        "posawesome.posawesome": _module("posawesome.posawesome", __path__=[]),
        PACKAGE: _module(PACKAGE, __path__=[]),
        f"{PACKAGE}.utils": api_utils,
        BATCH_MODULE: batch,
    }
    for name in ("erpnext", "erpnext.stock", "erpnext.stock.doctype", "erpnext.stock.doctype.batch"):
        stubs[name] = _module(name, __path__=[])
    spec = importlib.util.spec_from_file_location(f"{PACKAGE}.utilities", API_PATH / "utilities.py")
    module = importlib.util.module_from_spec(spec)
    patcher = patch.dict(sys.modules, stubs)
    patcher.start()
    spec.loader.exec_module(module)
    return module, patcher


class KitBatchTests(unittest.TestCase):
    def sell(self, *, stock=(("BATCH-1", 2), ("BATCH-2", 12)), **values):
        row = Row(
            {"idx": 1, "item_code": "BATCH-ITEM", "warehouse": "Shop", "qty": 5, **values},
        )
        utilities, patcher = _load_utilities(stock)
        self.addCleanup(patcher.stop)
        utilities.set_batch_nos_for_bundels(Row(packed_items=[row]), "warehouse", throw=True)
        return row

    def test_takes_the_first_batch_that_covers_the_quantity(self):
        row = self.sell()

        self.assertEqual(row.batch_no, "BATCH-2")
        # Without it ERPNext 15 and later ignore the batch number of the row.
        self.assertEqual(row.use_serial_batch_fields, 1)

    def test_keeps_a_batch_that_was_chosen_already(self):
        self.assertEqual(self.sell(batch_no="BATCH-2").batch_no, "BATCH-2")

    def test_says_so_when_the_chosen_batch_is_too_small(self):
        with self.assertRaisesRegex(ValueError, "BATCH-1 has only 2"):
            self.sell(batch_no="BATCH-1")

    def test_says_so_when_no_batch_covers_the_quantity(self):
        with self.assertRaisesRegex(ValueError, "BATCH-ITEM"):
            self.sell(stock=[("BATCH-1", 2)])

    def test_leaves_other_items_and_returns_alone(self):
        self.assertIsNone(self.sell(item_code="PLAIN-ITEM").batch_no)
        self.assertIsNone(self.sell(qty=-5).batch_no)


if __name__ == "__main__":
    unittest.main()
