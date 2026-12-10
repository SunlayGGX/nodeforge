// Source of the Python `hou` module (written to the Pyodide file system as /nodeforge/hou.py by runtime.ts).
// It wraps the JavaScript hou classes of src/ui/hou.ts (through the `_nf` bridge module), so edits stay undoable.
export const HOU_PY = String.raw`"""Nodeforge's Houdini-style scripting module (CPython in WebAssembly over the app's scene).

Scene edits go through the app, so they are undoable. Geometry is read-only, except the geometry of a Python SOP
while it cooks (node = hou.pwd(); geo = node.geometry()).
"""
import array
import functools
import json
import linecache
import math
import sys
import textwrap
import traceback
import types

import _nf
from js import Error as _JsError, Object as _JsObject
from pyodide.ffi import JsException, JsProxy, jsnull, to_js

_this = sys.modules[__name__]
_UNIT = 100.0  # shortcut: one network unit is 100 editor pixels (y up); match the editor's node size if scripts need exact spacing


# ------------------------------------------------------------------------------------------- exceptions and enums

class Error(Exception):
    """Base class of the hou exceptions."""


class OperationFailed(Error):
    """A scene operation failed (unknown node type, missing attribute, cycle ...)."""


class GeometryPermissionError(Error):
    """The geometry is read-only: only a Python SOP can change its own geometry, while it cooks."""


def _jsmsg(e):
    s = str(e)
    return s.split(': ', 1)[1] if s.split(': ', 1)[0].endswith('Error') and ': ' in s else s


def _converting(f):
    @functools.wraps(f)
    def call(*args, **kwargs):
        try:
            return f(*args, **kwargs)
        except JsException as e:
            msg = _jsmsg(e)
            if msg.startswith('GeometryPermissionError: '):
                raise GeometryPermissionError(msg[25:]) from None
            raise OperationFailed(msg) from None
    return call


def _guard(cls):
    """Turns JavaScript errors from the scene into hou exceptions in every public method."""
    for k, f in list(vars(cls).items()):
        if isinstance(f, types.FunctionType) and not k.startswith('_'):
            setattr(cls, k, _converting(f))
    return cls


class EnumValue:
    __slots__ = ('_enum', '_name')

    def __init__(self, enum, name):
        self._enum, self._name = enum, name

    def name(self):
        return self._name

    def __repr__(self):
        return f'{self._enum}.{self._name}'


def _enum(name, *values):
    return type(name, (), {v: EnumValue(name, v) for v in values})


attribType = _enum('attribType', 'Point', 'Prim', 'Vertex', 'Global')
attribData = _enum('attribData', 'Int', 'Float', 'String')
exprLanguage = _enum('exprLanguage', 'Hscript', 'Python')
_CLASS = {attribType.Point: 'point', attribType.Prim: 'prim', attribType.Vertex: 'vertex', attribType.Global: 'global'}
_LANG = {exprLanguage.Hscript: 'hscript', exprLanguage.Python: 'python'}


def _py(v):
    """JavaScript value -> Python (arrays become tuples)."""
    if isinstance(v, JsProxy):
        v = v.to_py()
    return tuple(v) if isinstance(v, list) else v


def _tojs(v):
    """Python value -> JavaScript (sequences become arrays)."""
    if v is None or isinstance(v, (str, int, float)):
        return v
    return to_js([x if isinstance(x, (str, int, float)) else float(x) for x in v])


# ------------------------------------------------------------------------------------------- math

class _Vector:
    __slots__ = ('_v',)
    _n = 0

    def __init__(self, *args):
        if len(args) == 1 and not isinstance(args[0], (int, float)):
            args = tuple(args[0])
        if not args:
            args = (0.0,) * self._n
        if len(args) != self._n:
            raise TypeError(f'{type(self).__name__} takes {self._n} values, got {len(args)}')
        self._v = [float(x) for x in args]

    @classmethod
    def _of(cls, values):
        v = object.__new__(cls)
        v._v = list(values)
        return v

    def __len__(self):
        return self._n

    def __getitem__(self, i):
        return self._v[i]

    def __setitem__(self, i, x):
        self._v[i] = float(x)

    def __iter__(self):
        return iter(self._v)

    def __repr__(self):
        return f"<hou.{type(self).__name__} [{', '.join(f'{x:g}' for x in self._v)}]>"

    def __eq__(self, o):
        try:
            return len(o) == self._n and all(a == b for a, b in zip(self._v, o))
        except TypeError:
            return NotImplemented

    def __hash__(self):
        return hash(tuple(self._v))

    def __add__(self, o):
        return self._of(a + b for a, b in zip(self._v, o, strict=True))

    __radd__ = __add__

    def __sub__(self, o):
        return self._of(a - b for a, b in zip(self._v, o, strict=True))

    def __rsub__(self, o):
        return self._of(b - a for a, b in zip(self._v, o, strict=True))

    def __neg__(self):
        return self._of(-a for a in self._v)

    def __mul__(self, o):
        if isinstance(o, (int, float)):
            return self._of(a * o for a in self._v)
        if isinstance(o, Matrix4) and self._n >= 3:
            return o._transform(self)
        return NotImplemented

    def __rmul__(self, o):
        return self._of(a * o for a in self._v) if isinstance(o, (int, float)) else NotImplemented

    def __truediv__(self, s):
        return self._of(a / s for a in self._v)

    def x(self):
        return self._v[0]

    def y(self):
        return self._v[1]

    def length(self):
        return math.sqrt(self.lengthSquared())

    def lengthSquared(self):
        return sum(a * a for a in self._v)

    def normalized(self):
        n = self.length()
        return self._of(a / n for a in self._v) if n else self._of(self._v)

    def dot(self, o):
        return sum(a * b for a, b in zip(self._v, o, strict=True))

    def distanceTo(self, o):
        return (self - o).length()

    def isAlmostEqual(self, o, tolerance=1e-5):
        return all(abs(a - b) <= tolerance for a, b in zip(self._v, o, strict=True))

    def setTo(self, values):
        self._v = type(self)(values)._v


class Vector2(_Vector):
    __slots__ = ()
    _n = 2


class Vector3(_Vector):
    __slots__ = ()
    _n = 3

    def z(self):
        return self._v[2]

    def cross(self, o):
        a, b = self._v, list(o)
        return Vector3._of((a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]))

    def angleTo(self, o):
        """Angle in degrees."""
        d = self.length() * Vector3(o).length()
        return math.degrees(math.acos(max(-1.0, min(1.0, self.dot(o) / d)))) if d else 0.0


class Vector4(_Vector):
    __slots__ = ()
    _n = 4

    def z(self):
        return self._v[2]

    def w(self):
        return self._v[3]


class Matrix4:
    """4x4 matrix with row vectors as in Houdini: points transform as p * m, the translation is the last row."""
    __slots__ = ('_m',)

    def __init__(self, values=0.0):
        if isinstance(values, Matrix4):
            values = values._m
        if isinstance(values, (int, float)):
            self._m = [[float(values) if r == c else 0.0 for c in range(4)] for r in range(4)]
            return
        flat = [float(x) for row in values for x in (row if hasattr(row, '__iter__') else (row,))]
        if len(flat) != 16:
            raise TypeError('Matrix4 takes 16 values, or 4 rows of 4')
        self._m = [flat[r * 4:r * 4 + 4] for r in range(4)]

    def __repr__(self):
        return '<hou.Matrix4 [' + ', '.join('[' + ', '.join(f'{x:g}' for x in row) + ']' for row in self._m) + ']>'

    def __eq__(self, o):
        return isinstance(o, Matrix4) and self._m == o._m

    __hash__ = None

    def __mul__(self, o):
        if isinstance(o, (int, float)):
            return Matrix4([[x * o for x in row] for row in self._m])
        if not isinstance(o, Matrix4):
            return NotImplemented
        a, b = self._m, o._m
        return Matrix4([[sum(a[r][k] * b[k][c] for k in range(4)) for c in range(4)] for r in range(4)])

    def __add__(self, o):
        return Matrix4([[x + y for x, y in zip(r, s)] for r, s in zip(self._m, o._m)])

    def __sub__(self, o):
        return Matrix4([[x - y for x, y in zip(r, s)] for r, s in zip(self._m, o._m)])

    def at(self, row, col):
        return self._m[row][col]

    def setAt(self, row, col, value):
        self._m[row][col] = float(value)

    def asTuple(self):
        return tuple(x for row in self._m for x in row)

    def asTupleOfTuples(self):
        return tuple(tuple(row) for row in self._m)

    def setToIdentity(self):
        self._m = Matrix4(1)._m

    def transposed(self):
        return Matrix4([list(col) for col in zip(*self._m)])

    def inverted(self):
        a = [row[:] + [1.0 if r == c else 0.0 for c in range(4)] for r, row in enumerate(self._m)]
        for c in range(4):
            p = max(range(c, 4), key=lambda r: abs(a[r][c]))
            if abs(a[p][c]) < 1e-12:
                raise OperationFailed('The matrix is singular')
            a[c], a[p] = a[p], a[c]
            a[c] = [x / a[c][c] for x in a[c]]
            for r in range(4):
                if r != c and a[r][c]:
                    f = a[r][c]
                    a[r] = [x - f * y for x, y in zip(a[r], a[c])]
        return Matrix4([row[4:] for row in a])

    def extractTranslates(self, transform_order='srt'):
        return Vector3(self._m[3][:3])

    def isAlmostEqual(self, o, tolerance=1e-5):
        return all(abs(x - y) <= tolerance for x, y in zip(self.asTuple(), o.asTuple()))

    def _transform(self, v):
        m, w = self._m, (v[3] if len(v) == 4 else 1.0)
        r = [v[0] * m[0][c] + v[1] * m[1][c] + v[2] * m[2][c] + w * m[3][c] for c in range(4)]
        if len(v) == 4:
            return Vector4._of(r)
        return Vector3._of(r[:3]) if r[3] in (0.0, 1.0) else Vector3._of(x / r[3] for x in r[:3])


def _three(x, y, z):
    return (x, y, z) if y is not None else tuple(x)


def _rotation(axis, degrees):
    a = math.radians(degrees)
    c, s = math.cos(a), math.sin(a)
    i, j = {'x': (1, 2), 'y': (2, 0), 'z': (0, 1)}[axis]
    m = Matrix4(1)
    m._m[i][i], m._m[i][j], m._m[j][i], m._m[j][j] = c, s, -s, c
    return m


class hmath:
    """Transform builders. With row vectors, a * b applies a first."""

    @staticmethod
    def identityTransform():
        return Matrix4(1)

    @staticmethod
    def buildTranslate(tx, ty=None, tz=None):
        m = Matrix4(1)
        m._m[3][:3] = [float(t) for t in _three(tx, ty, tz)]
        return m

    @staticmethod
    def buildScale(sx, sy=None, sz=None):
        s = (sx, sx, sx) if sy is None and isinstance(sx, (int, float)) else _three(sx, sy, sz)
        m = Matrix4(1)
        for k in range(3):
            m._m[k][k] = float(s[k])
        return m

    @staticmethod
    def buildRotate(rx, ry=None, rz=None, order='xyz'):
        """Rotation from Euler angles in degrees, applied in 'order'."""
        angles = dict(zip('xyz', _three(rx, ry, rz)))
        m = Matrix4(1)
        for axis in order:
            m = m * _rotation(axis, angles[axis])
        return m

    @staticmethod
    def degToRad(degrees):
        return math.radians(degrees)

    @staticmethod
    def radToDeg(radians):
        return math.degrees(radians)


class BoundingBox:
    __slots__ = ('_min', '_max')

    def __init__(self, xmin=0.0, ymin=0.0, zmin=0.0, xmax=0.0, ymax=0.0, zmax=0.0):
        self._min, self._max = Vector3(xmin, ymin, zmin), Vector3(xmax, ymax, zmax)

    def __repr__(self):
        a, b = self._min, self._max
        return f'<hou.BoundingBox [{a[0]:g}, {b[0]:g}, {a[1]:g}, {b[1]:g}, {a[2]:g}, {b[2]:g}]>'

    def minvec(self):
        return Vector3(self._min)

    def maxvec(self):
        return Vector3(self._max)

    def sizevec(self):
        return self._max - self._min

    def center(self):
        return (self._min + self._max) * 0.5

    def isValid(self):
        return all(a <= b for a, b in zip(self._min, self._max))


class Keyframe:
    """A key: a value at a frame (or at a time in seconds)."""
    __slots__ = ('_f', '_v')

    def __init__(self, value=None, time=None):
        self._v = None if value is None else float(value)
        self._f = None if time is None else time * fps() + 1

    def __repr__(self):
        return f'<hou.Keyframe frame={self._f} value={self._v}>'

    def frame(self):
        return self._f

    def setFrame(self, frame):
        self._f = float(frame)

    def time(self):
        return (self._f - 1) / fps()

    def setTime(self, time):
        self._f = time * fps() + 1

    def value(self):
        return self._v

    def setValue(self, value):
        self._v = float(value)


# ------------------------------------------------------------------------------------------- nodes and parms

_CATEGORY = {'obj': 'Object', 'rop': 'Driver', 'root': 'Manager'}


class NodeTypeCategory:
    __slots__ = ('_ctx',)

    def __init__(self, ctx):
        self._ctx = ctx

    def __repr__(self):
        return f'<hou.NodeTypeCategory {self.name()}>'

    def __eq__(self, o):
        return isinstance(o, NodeTypeCategory) and o._ctx == self._ctx

    def __hash__(self):
        return hash(self._ctx)

    def name(self):
        return _CATEGORY.get(self._ctx, self._ctx.capitalize())


@_guard
class NodeType:
    __slots__ = ('_js',)

    def __init__(self, js):
        self._js = js

    def __repr__(self):
        return f'<hou.NodeType for {self.category().name()} {self.name()}>'

    def name(self):
        return self._js.name()

    def description(self):
        return self._js.description()

    def category(self):
        return NodeTypeCategory(self._js.category())


def _node(js):
    if js is None or js is jsnull:
        return None
    return _NODE_CLASSES.get(js.type().category(), Node)(js)


@_guard
class Node:
    """A node of the scene (paths as in Houdini: /obj/geo1/box1)."""
    __slots__ = ('_js', '_id')

    def __init__(self, js):
        self._js, self._id = js, js.sessionId()

    def __eq__(self, o):
        return isinstance(o, Node) and o._id == self._id

    def __hash__(self):
        return hash(self._id)

    def __repr__(self):
        return f'<hou.{type(self).__name__} of type {self.type().name()} at {self.path()}>'

    def sessionId(self):
        return self._id

    def path(self):
        return self._js.path()

    def name(self):
        return self._js.name()

    def setName(self, name, unique_name=False):
        self._js.setName(name)

    def type(self):
        return NodeType(self._js.type())

    def parent(self):
        return _node(self._js.parent())

    def children(self):
        return tuple(_node(c) for c in self._js.children())

    def node(self, node_path):
        return _node(self._js.node(node_path))

    def createNode(self, node_type_name, node_name=None, run_init_scripts=True, load_contents=True, exact_type_name=False):
        return _node(self._js.createNode(node_type_name, node_name))

    def destroy(self):
        self._js.destroy()

    def setInput(self, input_index, item_to_become_input, output_index=0):
        self._js.setInput(input_index, None if item_to_become_input is None else item_to_become_input._js, output_index)

    def setFirstInput(self, item_to_become_input, output_index=0):
        self.setInput(0, item_to_become_input, output_index)

    def inputs(self):
        return tuple(_node(n) for n in self._js.inputs())

    def outputs(self):
        return tuple(_node(n) for n in self._js.outputs())

    def setDisplayFlag(self, on):
        self._js.setDisplayFlag(bool(on))

    def isDisplayFlagSet(self):
        return self._js.isDisplayFlagSet()

    def setRenderFlag(self, on):
        """The render flag follows the display flag in Nodeforge."""
        self._js.setDisplayFlag(bool(on))

    def isRenderFlagSet(self):
        return self._js.isDisplayFlagSet()

    def setBypassFlag(self, on):
        self._js.setBypassFlag(bool(on))

    def isBypassed(self):
        return self._js.isBypassed()

    def setSelected(self, on, clear_all_selected=False):
        self._js.setSelected(bool(on))

    def parm(self, parm_path):
        js = self._js.parm(parm_path)
        return Parm(js) if js else None

    def parmTuple(self, parm_path):
        js = self._js.parmTuple(parm_path)
        return ParmTuple(js) if js else None

    def parms(self):
        return tuple(Parm(p) for p in self._js.parms())

    def evalParm(self, parm_path):
        p = self.parm(parm_path)
        if p is None:
            raise OperationFailed(f'Invalid parameter name "{parm_path}"')
        return p.eval()

    def evalParmTuple(self, parm_path):
        p = self.parmTuple(parm_path)
        if p is None:
            raise OperationFailed(f'Invalid parameter name "{parm_path}"')
        return p.eval()

    def setParms(self, parm_dict):
        """Sets several parameters ({'tx': 1, 't': (0, 1, 0)}) as one undo step."""
        values = {k: list(v) if isinstance(v, _Vector) else v for k, v in parm_dict.items()}
        self._js.setParms(to_js(values, dict_converter=_JsObject.fromEntries))

    def geometry(self):
        js = self._js.geometry()
        return Geometry(js) if js else None

    def cook(self, force=False, frame_range=()):
        self._js.cook(force)
        errors = self._js.errors()
        if len(errors):
            raise OperationFailed(errors[0])

    def errors(self):
        return tuple(self._js.errors())

    def warnings(self):
        return tuple(self._js.warnings())

    def layoutChildren(self, items=(), horizontal_spacing=-1.0, vertical_spacing=-1.0):
        self._js.layoutChildren()

    def position(self):
        x, y = self._js.position()
        return Vector2(x / _UNIT, -y / _UNIT)

    def setPosition(self, position):
        self._js.setPosition(position[0] * _UNIT, -position[1] * _UNIT)

    def move(self, amount):
        p = self.position()
        self.setPosition((p[0] + amount[0], p[1] + amount[1]))

    def expressionLanguage(self):
        return exprLanguage.Python if self._js.expressionLanguage() == 'python' else exprLanguage.Hscript

    def setExpressionLanguage(self, language):
        self._js.setExpressionLanguage(_LANG[language])


_NODE_CLASSES = {}
for _ctx, _name in (('obj', 'ObjNode'), ('sop', 'SopNode'), ('vop', 'VopNode'), ('dop', 'DopNode'), ('mat', 'MatNode'),
                    ('cop', 'CopNode'), ('chop', 'ChopNode'), ('top', 'TopNode'), ('rop', 'RopNode'), ('lop', 'LopNode')):
    _NODE_CLASSES[_ctx] = globals()[_name] = type(_name, (Node,), {'__slots__': ()})

_FLOATS = ('float', 'vec2', 'vec3', 'vec4', 'color')


def _cast(kind, v):
    return float(v) if kind in _FLOATS else int(v) if kind in ('int', 'toggle') else _py(v)


@_guard
class Parm:
    __slots__ = ('_js',)

    def __init__(self, js):
        self._js = js

    def __repr__(self):
        return self._js.toString()

    def __eq__(self, o):
        return isinstance(o, Parm) and o.path() == self.path()

    def __hash__(self):
        return hash(self.path())

    def name(self):
        return self._js.name()

    def description(self):
        return self._js.description()

    def path(self):
        return f'{self._js.node().path()}/{self.name()}'

    def node(self):
        return _node(self._js.node())

    def tuple(self):
        return ParmTuple(self._js.tuple())

    def eval(self):
        return _cast(self._js.d.type, self._js.eval())

    def evalAtFrame(self, frame):
        return _cast(self._js.d.type, self._js.evalAtFrame(frame))

    def evalAsFloat(self):
        return float(self._js.eval())

    def evalAsInt(self):
        return int(round(float(self._js.eval())))

    def evalAsString(self):
        return self._js.evalAsString()

    def rawValue(self):
        return _py(self._js.rawValue())

    def set(self, value):
        self._js.set(_tojs(value))

    def expression(self):
        return self._js.expression()

    def expressionLanguage(self):
        return self.node().expressionLanguage()

    def setExpression(self, expression, language=None, replace_expression=True):
        """Sets an expression; a language sets the node's expression language (it applies to all its parms)."""
        if language is not None:
            self.node().setExpressionLanguage(language)
        self._js.setExpression(expression)

    def setKeyframe(self, keyframe):
        if keyframe.frame() is None:
            raise OperationFailed('The keyframe has no frame')
        self._js.setKeyframe(keyframe.frame(), keyframe.value())

    def keyframes(self):
        keys = []
        for k in self._js.keyframes():
            key = Keyframe(k.value)
            key.setFrame(k.frame)
            keys.append(key)
        return tuple(keys)

    def deleteAllKeyframes(self):
        self._js.deleteAllKeyframes()


@_guard
class ParmTuple:
    __slots__ = ('_js',)

    def __init__(self, js):
        self._js = js

    def __repr__(self):
        return self._js.toString()

    def __len__(self):
        return len(self._js.parms())

    def __iter__(self):
        return iter([Parm(p) for p in self._js.parms()])

    def __getitem__(self, index):
        return [Parm(p) for p in self._js.parms()][index]

    def name(self):
        return self._js.name()

    def node(self):
        return _node(self._js.node())

    def eval(self):
        v, kind = self._js.eval(), self._js.d.type
        return tuple(_cast(kind, x) for x in (v if isinstance(v, JsProxy) else (v,)))

    def set(self, values):
        vals = [values] if isinstance(values, (str, int, float)) else list(values)
        self._js.set(vals[0] if len(vals) == 1 else _tojs(vals))


# ------------------------------------------------------------------------------------------- geometry

def _aname(name_or_attrib):
    return name_or_attrib.name() if isinstance(name_or_attrib, Attrib) else name_or_attrib


class Geometry:
    """Points, primitives and attributes of a SOP's output."""
    __slots__ = ('_js', '_types')

    def __init__(self, js):
        self._js, self._types = js, {}

    def __repr__(self):
        return self._js.toString()

    def _attr(self, cls, name):
        """(size, type) of an attribute, cached."""
        info = self._types.get((cls, name))
        if info is None:
            js = self._js.findAttrib(cls, name)
            if not js:
                raise OperationFailed(f'No {cls} attribute "{name}"')
            info = self._types[(cls, name)] = (js.size, js.type)
        return info

    def _get(self, cls, i, name):
        size, kind = self._attr(cls, name)
        v = self._js.elemValue(cls, i, name)
        if kind == 'string':
            return v
        conv = float if kind == 'float' else int
        return tuple(conv(x) for x in v) if size > 1 else conv(v)

    def _set(self, cls, i, name, value):
        size, kind = self._attr(cls, name)
        vals = [value] if isinstance(value, (str, int, float)) else list(value)
        if len(vals) != size:
            raise OperationFailed(f'"{name}" needs {size} values')
        self._js.setElemValue(cls, i, name, vals[0] if size == 1 else _tojs(vals))

    def _values(self, cls, name, kind):
        vals = self._js.attribValues(cls, name).to_py()  # a memoryview of doubles, or a list of strings
        return tuple(int(x) for x in vals) if kind == 'int' else tuple(vals)

    def _setValues(self, cls, name, values, kind):
        if kind == 'string':
            self._js.setAttribValues(cls, name, to_js([str(x) for x in values]))
            return
        if not (isinstance(values, array.array) and values.typecode == 'd'):
            values = array.array('d', values)
        self._js.setAttribValues(cls, name, to_js(memoryview(values)))

    def _find(self, cls, name):
        return Attrib(self, cls, name) if self._js.findAttrib(cls, name) else None

    def points(self):
        return tuple(Point(self, i) for i in range(self._js.numPoints()))

    def prims(self):
        return tuple(Prim(self, i) for i in range(self._js.numPrims()))

    def iterPoints(self):
        return (Point(self, i) for i in range(self._js.numPoints()))

    def iterPrims(self):
        return (Prim(self, i) for i in range(self._js.numPrims()))

    def point(self, index):
        return Point(self, index) if 0 <= index < self._js.numPoints() else None

    def prim(self, index):
        return Prim(self, index) if 0 <= index < self._js.numPrims() else None

    def createPoint(self):
        return Point(self, self._js.createPoint().number())

    def createPoints(self, point_positions):
        flat = array.array('d', (float(c) for p in point_positions for c in p))
        first = self._js.createPoints(to_js(memoryview(flat)))
        return tuple(Point(self, first + k) for k in range(len(flat) // 3))

    def createPolygon(self, is_closed=True):
        return Prim(self, self._js.createPolygon(bool(is_closed)).number())

    def addAttrib(self, type, name, default_value, transform_as_normal=False, create_local_variable=True):
        """New attribute; the default value sets its data type (int, float, str) and size (a tuple's length)."""
        cls, d = _CLASS[type], default_value
        if isinstance(d, str):
            self._js.addAttrib(cls, name, d)
        elif isinstance(d, (int, float)):
            self._js.addAttrib(cls, name, d, 'int' if isinstance(d, int) else 'float')
        else:
            d = list(d)
            self._js.addAttrib(cls, name, _tojs(d), 'int' if all(isinstance(x, int) for x in d) else 'float')
        self._types.pop((cls, name), None)
        return Attrib(self, cls, name)

    def findPointAttrib(self, name):
        return self._find('point', name)

    def findPrimAttrib(self, name):
        return self._find('prim', name)

    def findVertexAttrib(self, name):
        return self._find('vertex', name)

    def findGlobalAttrib(self, name):
        return self._find('global', name)

    def pointAttribs(self):
        return tuple(Attrib(self, 'point', n) for n in self._js.pointAttribs())

    def primAttribs(self):
        return tuple(Attrib(self, 'prim', n) for n in self._js.primAttribs())

    def vertexAttribs(self):
        return tuple(Attrib(self, 'vertex', n) for n in self._js.vertexAttribs())

    def globalAttribs(self):
        return tuple(Attrib(self, 'global', n) for n in self._js.globalAttribs())

    def attribValue(self, name_or_attrib):
        """Value of a global (detail) attribute."""
        return _py(self._js.attribValue(_aname(name_or_attrib)))

    def setGlobalAttribValue(self, name_or_attrib, attrib_value):
        self._js.setGlobalAttribValue(_aname(name_or_attrib), _tojs(attrib_value))

    def boundingBox(self):
        bb = self._js.boundingBox()
        (x0, y0, z0), (x1, y1, z1) = bb.minvec(), bb.maxvec()
        return BoundingBox(x0, y0, z0, x1, y1, z1)

    def pointFloatAttribValuesAsString(self, name):
        """Point values as packed 32-bit floats (for numpy.frombuffer)."""
        return array.array('f', self._values('point', name, 'float')).tobytes()

    def setPointFloatAttribValuesFromString(self, name, values):
        a = array.array('f')
        a.frombytes(values)
        self._setValues('point', name, a, 'float')


# bulk access, e.g. pointFloatAttribValues / setPointFloatAttribValues: flat sequences moved as one typed array
for _c in ('point', 'prim', 'vertex'):
    for _k in ('float', 'int', 'string'):
        _n = _c + _k.capitalize() + 'AttribValues'
        setattr(Geometry, _n, (lambda c, k: lambda self, name: self._values(c, name, k))(_c, _k))
        setattr(Geometry, 'set' + _n[0].upper() + _n[1:], (lambda c, k: lambda self, name, values: self._setValues(c, name, values, k))(_c, _k))
_guard(Geometry)


@_guard
class Attrib:
    __slots__ = ('_geo', '_cls', '_name')

    def __init__(self, geo, cls, name):
        self._geo, self._cls, self._name = geo, cls, name

    def __repr__(self):
        return f'<hou.Attrib {self._cls.capitalize()} {self._name}>'

    def name(self):
        return self._name

    def type(self):
        return {v: k for k, v in _CLASS.items()}[self._cls]

    def dataType(self):
        return {'float': attribData.Float, 'int': attribData.Int, 'string': attribData.String}[self._geo._attr(self._cls, self._name)[1]]

    def size(self):
        return self._geo._attr(self._cls, self._name)[0]

    def geometry(self):
        return self._geo


@_guard
class Point:
    __slots__ = ('_geo', '_i')

    def __init__(self, geo, index):
        self._geo, self._i = geo, index

    def __repr__(self):
        return f'<hou.Point #{self._i}>'

    def __eq__(self, o):
        return isinstance(o, Point) and o._geo is self._geo and o._i == self._i

    def __hash__(self):
        return hash((id(self._geo), self._i))

    def number(self):
        return self._i

    def geometry(self):
        return self._geo

    def position(self):
        return Vector3._of(self._geo._get('point', self._i, 'P'))

    def setPosition(self, position):
        self._geo._set('point', self._i, 'P', position)

    def attribValue(self, name_or_attrib):
        return self._geo._get('point', self._i, _aname(name_or_attrib))

    def setAttribValue(self, name_or_attrib, attrib_value):
        self._geo._set('point', self._i, _aname(name_or_attrib), attrib_value)


@_guard
class Prim:
    __slots__ = ('_geo', '_i')

    def __init__(self, geo, index):
        self._geo, self._i = geo, index

    def __repr__(self):
        return f'<hou.Prim #{self._i}>'

    def __eq__(self, o):
        return isinstance(o, Prim) and o._geo is self._geo and o._i == self._i

    def __hash__(self):
        return hash((id(self._geo), self._i))

    def number(self):
        return self._i

    def geometry(self):
        return self._geo

    def points(self):
        return tuple(Point(self._geo, p) for p in self._geo._js.primPoints(self._i))

    def numVertices(self):
        return len(self._geo._js.primPoints(self._i))

    def vertices(self):
        return tuple(Vertex(self, k) for k in range(self.numVertices()))

    def vertex(self, index):
        return Vertex(self, index)

    def isClosed(self):
        return self._geo._js.g.prims[self._i].closed

    def addVertex(self, point):
        self._geo._js.addVertex(self._i, point.number() if isinstance(point, Point) else int(point))
        return Vertex(self, self.numVertices() - 1)

    def attribValue(self, name_or_attrib):
        return self._geo._get('prim', self._i, _aname(name_or_attrib))

    def setAttribValue(self, name_or_attrib, attrib_value):
        self._geo._set('prim', self._i, _aname(name_or_attrib), attrib_value)


Polygon = Face = Prim


@_guard
class Vertex:
    __slots__ = ('_prim', '_k')

    def __init__(self, prim, k):
        self._prim, self._k = prim, k

    def __repr__(self):
        return f'<hou.Vertex #{self._k} of prim #{self._prim._i}>'

    def number(self):
        return self._k

    def linearNumber(self):
        return self._prim._geo._js.vertexIndex(self._prim._i, self._k)

    def prim(self):
        return self._prim

    def geometry(self):
        return self._prim._geo

    def point(self):
        return Point(self._prim._geo, self._prim._geo._js.primPoints(self._prim._i)[self._k])

    def attribValue(self, name_or_attrib):
        """Vertex attribute value; falls back to the point attribute."""
        geo, name = self._prim._geo, _aname(name_or_attrib)
        if geo._js.findAttrib('vertex', name):
            return geo._get('vertex', self.linearNumber(), name)
        return self.point().attribValue(name)

    def setAttribValue(self, name_or_attrib, attrib_value):
        self._prim._geo._set('vertex', self.linearNumber(), _aname(name_or_attrib), attrib_value)


# ------------------------------------------------------------------------------------------- module functions

def node(path):
    """The node at an absolute path, or at a path relative to hou.pwd(); None if there is none."""
    return _node(_nf.node(path))


def pwd():
    """The node whose code or expression is running (a Python SOP, ...), else the current network."""
    return _node(_nf.pwd())


def cd(path):
    _nf.cd(path)


def root():
    return _node(_nf.root())


def selectedNodes():
    return tuple(_node(n) for n in _nf.selected())


def frame():
    return float(_nf.frame())


def intFrame():
    return int(round(frame()))


def setFrame(frame):
    _nf.setFrame(frame)


def time():
    return (frame() - 1) / fps()


def setTime(time):
    _nf.setFrame(time * fps() + 1)


def fps():
    return float(_nf.fps())


def evalParm(path):
    """Value of a parameter by path ('tx', '../xform1/tx', '/obj/geo1/xform1/ty')."""
    return _py(_nf.evalParm(path))


def ch(path):
    return float(_nf.evalParm(path))


def chs(path):
    return str(_nf.evalParm(path))


def parm(path):
    i = path.rfind('/')
    n = pwd() if i < 0 else node(path[:i] or '/')
    return n.parm(path[i + 1:]) if n else None


def parmTuple(path):
    i = path.rfind('/')
    n = pwd() if i < 0 else node(path[:i] or '/')
    return n.parmTuple(path[i + 1:]) if n else None


for _f in (node, cd, setFrame, evalParm, ch, chs):
    globals()[_f.__name__] = _converting(_f)


# ------------------------------------------------------------------------------------------- runtime (used by the app)

class _WorkItem:
    """The work item a Python Script TOP is processing."""
    __slots__ = ('index', '_attribs')

    def __init__(self, index, attribs):
        self.index, self._attribs = index, attribs

    def __repr__(self):
        return f'<WorkItem {self.index}>'

    def attribNames(self):
        return list(self._attribs)

    def attribValue(self, name):
        return self._attribs.get(name)

    def setIntAttrib(self, name, value):
        self._attribs[name] = int(value)

    def setFloatAttrib(self, name, value):
        self._attribs[name] = float(value)

    def setStringAttrib(self, name, value):
        self._attribs[name] = str(value)


_compiled = {}
_xglobals = {}


def _compile(src, name, mode='exec'):
    code = _compiled.get((src, name, mode))
    if code is None:
        if len(_compiled) > 500:
            _compiled.clear()
        code = _compiled[(src, name, mode)] = compile(src, name, mode)
    return code


def _format(e, src, name):
    """Traceback text from the first frame of 'name' on, without frames of this module."""
    if src is not None:
        linecache.cache[name] = (len(src), None, src.splitlines(True), name)
    te = traceback.TracebackException.from_exception(e)
    stack = list(te.stack)
    first = next((i for i, f in enumerate(stack) if f.filename == name), 0)
    te.stack = traceback.StackSummary.from_list([f for f in stack[first:] if f.filename != __file__])
    return ''.join(te.format()).rstrip()


def _run(src, name, work_item=None):
    """Runs a script with hou imported. Returns None, or the traceback text if it raised."""
    ns = {'__name__': '__main__', '__file__': name, 'hou': _this}
    if work_item is not None:
        ns['work_item'] = work_item
    try:
        exec(_compile(src, name), ns)
    except BaseException as e:
        return _format(e, src, name)


def _item(src, name, index, attribs):
    """Runs a Python Script TOP on one work item; returns JSON {attribs, error}."""
    item = _WorkItem(index, json.loads(attribs))
    error = _run(src, name, item)
    return json.dumps({'attribs': item._attribs, 'error': error})


def _expr(src, name):
    """Evaluates a parameter expression: one line is an expression, more lines are a function body that returns.
    Returns a number or a string, or a JavaScript Error to throw."""
    try:
        f = _compiled.get((src, name, 'expr'))
        if f is None:
            if not _xglobals:
                _xglobals.update((k, v) for k, v in vars(math).items() if not k.startswith('_'))
                _xglobals.update(hou=_this, math=math, ch=ch, chs=chs, evalParm=evalParm, frame=frame, time=time, fps=fps, pwd=pwd, node=node, parm=parm)
            body = textwrap.dedent(src).strip()
            if '\n' in body:
                ns = {}
                exec(compile('def _expr():\n' + textwrap.indent(body, '    '), name, 'exec'), _xglobals, ns)
                f = ns['_expr']
            else:
                code = compile(body, name, 'eval')
                f = lambda: eval(code, _xglobals)
            _compiled[(src, name, 'expr')] = f
        r = f()
        return r if isinstance(r, (int, float, str)) else str(r)
    except Exception as e:
        return _JsError.new(_jsmsg(e) if isinstance(e, JsException) else traceback.format_exception_only(e)[-1].strip())


def _shell(write_out, write_err):
    """Interactive console of the Python Shell pane, with hou imported."""
    from pyodide.console import Console, repr_shorten

    class Shell(Console):
        async def runcode(self, source, code):
            # results and errors are written here, in the command's own task, so they keep their order
            _nf.batch(1)  # one undo step per command
            try:
                r = await super().runcode(source, code)
                if r is not None:
                    self.globals['_'] = r
                    write_out(repr_shorten(r, 4000) + '\n')
            except BaseException as e:
                write_err(_format(e, source, self.filename) + '\n')
            finally:
                _nf.batch(-1)

        def run(self, line):
            """Pushes one line; returns 'incomplete', 'syntax-error' or 'complete'. Output arrives through the callbacks."""
            fut = self.push(line)
            if fut.syntax_check == 'syntax-error':
                write_err(fut.formatted_error)
            return fut.syntax_check

        def completions(self, source):
            words, start = self.complete(source)
            return to_js([start, *words])

    return Shell({'__name__': '__main__', 'hou': _this}, stdout_callback=write_out, stderr_callback=write_err)
`;
