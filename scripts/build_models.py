"""Headless Blender script to generate stylized 3D .glb models for Baguette & Bark.
Run with: blender --background --python scripts/build_models.py
"""
import math
import os
import bpy
import bmesh
from mathutils import Vector, Matrix, Euler

OUT_DIR = os.path.abspath("assets/models")
os.makedirs(OUT_DIR, exist_ok=True)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(name, color, roughness=0.55, metallic=0.0, emission=None, emission_strength=0.0):
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None and emission_strength > 0:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    # Multiply base color with vertex color attribute 'Col' for subtle stylized AO
    vcol = nt.nodes.new("ShaderNodeVertexColor")
    vcol.layer_name = "Col"
    mix = nt.nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.blend_type = "MULTIPLY"
    mix.inputs["Factor"].default_value = 1.0
    mix.inputs["A"].default_value = (*color, 1.0)

    nt.links.new(vcol.outputs["Color"], mix.inputs["B"])
    nt.links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def bake_uv_and_ao(obj):
    """Ensure mesh has UVMap and stylized vertical/ambient vertex color shading."""
    mesh = obj.data
    if not isinstance(mesh, bpy.types.Mesh):
        return
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bm.verts.ensure_lookup_table()

    # Compute simple box-projected UVs so TEXCOORD_0 is always present and clean
    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x, co.y
            elif ax >= ay and ax >= az:
                u, v = co.y, co.z
            else:
                u, v = co.x, co.z
            loop[uv_layer].uv = (u * 0.5 + 0.5, v * 0.5 + 0.5)

    # Compute stylized vertical gradient + normal-up AO in vertex colors
    zs = [v.co.z for v in bm.verts] or [0.0]
    zmin, zmax = min(zs), max(zs)
    zspan = max(zmax - zmin, 1e-4)

    col_layer = bm.loops.layers.color.get("Col")
    if col_layer is None:
        col_layer = bm.loops.layers.color.new("Col")

    for face in bm.faces:
        for loop in face.loops:
            v = loop.vert
            t = (v.co.z - zmin) / zspan
            up = max(0.0, min(1.0, (v.normal.z + 1.0) * 0.5))
            shade = 0.76 + 0.16 * t + 0.12 * up
            shade = max(0.68, min(1.04, shade))
            loop[col_layer] = (shade, shade, shade, 1.0)

    bm.to_mesh(mesh)
    bm.free()
    mesh.update()


def add_sculpted_box(name, size, loc=(0, 0, 0), rot=(0, 0, 0), bevel=0.04, taper_top=1.0, mat=None):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    sx, sy, sz = size
    for v in bm.verts:
        t = 1.0 if v.co.z < 0 else taper_top
        v.co.x *= sx * t
        v.co.y *= sy * t
        v.co.z *= sz
    if bevel > 0:
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=min(bevel, min(sx, sy, sz) * 0.35),
            segments=2,
            affect="EDGES",
            clamp_overlap=True,
        )
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = rot
    for p in mesh.polygons:
        p.use_smooth = True
    if mat:
        obj.data.materials.append(mat)
    bake_uv_and_ao(obj)
    return obj


def add_capsule_limb(name, r_top, r_bot, length, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, segs=12):
    """Creates a tapered limb mesh whose origin is at the TOP joint (z=0), extending to z=-length."""
    bm = bmesh.new()
    rings = 5
    ring_verts = []
    for i in range(rings + 1):
        t = i / rings
        z = -t * length
        # Slight rounded cap bulge at top and bottom
        if i == 0:
            r = r_top * 0.45
        elif i == rings:
            r = r_bot * 0.45
        else:
            r = r_top * (1.0 - t) + r_bot * t
        verts = []
        for s in range(segs):
            a = 2.0 * math.pi * s / segs
            verts.append(bm.verts.new((math.cos(a) * r, math.sin(a) * r, z)))
        ring_verts.append(verts)

    for i in range(rings):
        r0 = ring_verts[i]
        r1 = ring_verts[i + 1]
        for s in range(segs):
            sn = (s + 1) % segs
            bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))
    # Cap top and bottom
    bm.faces.new(list(reversed(ring_verts[0])))
    bm.faces.new(ring_verts[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = rot
    for p in mesh.polygons:
        p.use_smooth = True
    if mat:
        obj.data.materials.append(mat)
    bake_uv_and_ao(obj)
    return obj


def add_ellipsoid(name, radii, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, segs=16, rings=10):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=1.0)
    rx, ry, rz = radii
    for v in bm.verts:
        v.co.x *= rx
        v.co.y *= ry
        v.co.z *= rz
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = rot
    for p in mesh.polygons:
        p.use_smooth = True
    if mat:
        obj.data.materials.append(mat)
    bake_uv_and_ao(obj)
    return obj


def add_cylinder(name, r_top, r_bot, height, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, segs=14):
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=r_bot,
        radius2=r_top,
        depth=height,
    )
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = rot
    for p in mesh.polygons:
        p.use_smooth = True
    if mat:
        obj.data.materials.append(mat)
    bake_uv_and_ao(obj)
    return obj


def add_empty(name, loc=(0, 0, 0), parent=None):
    emp = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(emp)
    emp.location = loc
    if parent:
        emp.parent = parent
    return emp


def parent_keep_local(child, parent):
    child.parent = parent


def ground_root(root):
    bpy.context.view_layer.update()
    min_z = 1e9
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH":
            for corner in obj.bound_box:
                w = obj.matrix_world @ Vector(corner)
                if w.z < min_z:
                    min_z = w.z
    if min_z < 1e8:
        root.location.z -= min_z
        bpy.context.view_layer.update()


def export_glb(filename):
    path = os.path.join(OUT_DIR, filename)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        export_lights=False,
        export_cameras=False,
        export_yup=True,
        export_apply=False,
        export_image_format="WEBP",
        export_image_quality=85,
    )
    print(f"Exported {path} ({os.path.getsize(path)} bytes)")


# ---------------------------------------------------------------------------
# 1. COURIER (Protagonist - stylized feature-animation proportions)
# ---------------------------------------------------------------------------
def build_courier():
    clear_scene()
    root = add_empty("CourierRoot")

    m_jacket = make_mat("CourierJacket", (0.14, 0.24, 0.42), roughness=0.45)
    m_scarf = make_mat("CourierScarf", (0.86, 0.16, 0.14), roughness=0.55)
    m_pants = make_mat("CourierPants", (0.16, 0.15, 0.19), roughness=0.65)
    m_boots = make_mat("CourierBoots", (0.28, 0.16, 0.09), roughness=0.4)
    m_skin = make_mat("CourierSkin", (0.92, 0.72, 0.58), roughness=0.5)
    m_hair = make_mat("CourierHair", (0.18, 0.11, 0.07), roughness=0.6)
    m_leather = make_mat("CourierLeather", (0.45, 0.24, 0.11), roughness=0.45)
    m_cure = make_mat("CureGlow", (0.12, 0.96, 0.78), roughness=0.15, emission=(0.1, 0.95, 0.78), emission_strength=2.2)
    m_eye = make_mat("EyeDark", (0.05, 0.06, 0.09), roughness=0.15)
    m_white = make_mat("EyeWhite", (0.96, 0.97, 0.98), roughness=0.2)

    # Torso pivot at hip height (0.85)
    torso = add_empty("Torso", (0, 0, 0.85), root)
    # Heroic tapered V-chest
    chest = add_sculpted_box("Chest", (0.48, 0.30, 0.52), (0, 0, 0.28), bevel=0.07, taper_top=1.35, mat=m_jacket)
    parent_keep_local(chest, torso)
    belt = add_sculpted_box("Belt", (0.44, 0.28, 0.09), (0, 0, 0.03), bevel=0.02, mat=m_leather)
    parent_keep_local(belt, torso)
    # Red courier neckerchief / scarf
    scarf = add_ellipsoid("ScarfCollar", (0.24, 0.21, 0.09), (0, 0, 0.54), mat=m_scarf)
    parent_keep_local(scarf, torso)
    scarf_tail = add_sculpted_box("ScarfTail", (0.12, 0.06, 0.28), (0.06, -0.18, 0.42), (0.35, 0.0, 0.15), bevel=0.02, mat=m_scarf)
    parent_keep_local(scarf_tail, torso)

    # Messenger Satchel with glowing Cure Vial visible on back/hip!
    satchel = add_sculpted_box("Satchel", (0.16, 0.28, 0.28), (-0.28, -0.06, 0.10), (0, 0.12, 0), bevel=0.04, mat=m_leather)
    parent_keep_local(satchel, torso)
    cure_vial = add_cylinder("CureVial", 0.055, 0.055, 0.22, (-0.31, -0.08, 0.26), (0.18, -0.2, 0), mat=m_cure)
    parent_keep_local(cure_vial, torso)

    # Head pivot
    head = add_empty("Head", (0, 0, 0.58), torso)
    skull = add_ellipsoid("Skull", (0.19, 0.21, 0.23), (0, 0.01, 0.20), mat=m_skin)
    parent_keep_local(skull, head)
    jaw = add_sculpted_box("Jaw", (0.22, 0.20, 0.14), (0, 0.05, 0.08), bevel=0.04, taper_top=1.15, mat=m_skin)
    parent_keep_local(jaw, head)
    nose = add_sculpted_box("Nose", (0.05, 0.09, 0.09), (0, 0.22, 0.17), (0.15, 0, 0), bevel=0.02, mat=m_skin)
    parent_keep_local(nose, head)
    # Expressive swept hair + Parisian flat cap
    hair = add_ellipsoid("Hair", (0.21, 0.23, 0.17), (0, -0.02, 0.30), mat=m_hair)
    parent_keep_local(hair, head)
    cap = add_ellipsoid("BeretCap", (0.24, 0.26, 0.09), (0.02, -0.01, 0.39), (0.1, -0.14, 0), mat=m_jacket)
    parent_keep_local(cap, head)
    brim = add_sculpted_box("CapBrim", (0.24, 0.14, 0.03), (0, 0.19, 0.34), (0.12, 0, 0), bevel=0.01, mat=m_jacket)
    parent_keep_local(brim, head)
    # Eyes
    for side, sx in (("L", -0.075), ("R", 0.075)):
        ew = add_ellipsoid(f"EyeW_{side}", (0.042, 0.025, 0.048), (sx, 0.185, 0.22), mat=m_white)
        ep = add_ellipsoid(f"EyeP_{side}", (0.022, 0.02, 0.028), (sx, 0.202, 0.22), mat=m_eye)
        parent_keep_local(ew, head)
        parent_keep_local(ep, head)

    # Arms (pivoted at shoulders)
    for side, sx in (("L", -0.35), ("R", 0.35)):
        arm = add_empty(f"Arm{side}", (sx, 0, 0.48), torso)
        sleeve = add_capsule_limb(f"Sleeve_{side}", 0.09, 0.07, 0.42, (0, 0, 0), mat=m_jacket)
        hand = add_ellipsoid(f"Hand_{side}", (0.075, 0.075, 0.085), (0, 0, -0.45), mat=m_skin)
        parent_keep_local(sleeve, arm)
        parent_keep_local(hand, arm)
        if side == "R":
            add_empty("BaguetteSocket", (0, 0.06, -0.46), arm)

    # Legs (pivoted at hips)
    for side, sx in (("L", -0.14), ("R", 0.14)):
        leg = add_empty(f"Leg{side}", (sx, 0, 0.85), root)
        thigh = add_capsule_limb(f"LegMesh_{side}", 0.11, 0.075, 0.68, (0, 0, 0), mat=m_pants)
        boot = add_sculpted_box(f"Boot_{side}", (0.14, 0.26, 0.16), (0, 0.05, -0.74), bevel=0.04, mat=m_boots)
        parent_keep_local(thigh, leg)
        parent_keep_local(boot, leg)

    ground_root(root)
    export_glb("courier.glb")


# ---------------------------------------------------------------------------
# 2. DOG SIDEKICK ("Biscuit")
# ---------------------------------------------------------------------------
def build_dog():
    clear_scene()
    root = add_empty("DogRoot")

    m_fur = make_mat("DogFur", (0.82, 0.56, 0.28), roughness=0.65)
    m_belly = make_mat("DogBelly", (0.95, 0.86, 0.72), roughness=0.65)
    m_ear = make_mat("DogEar", (0.48, 0.27, 0.12), roughness=0.6)
    m_bandana = make_mat("DogBandana", (0.15, 0.65, 0.88), roughness=0.5)
    m_nose = make_mat("DogNose", (0.08, 0.07, 0.08), roughness=0.2)
    m_white = make_mat("DogEyeW", (0.97, 0.97, 0.98), roughness=0.2)

    body = add_empty("Body", (0, 0, 0.42), root)
    torso = add_ellipsoid("DogTorso", (0.18, 0.34, 0.18), (0, 0, 0.04), mat=m_fur)
    chest = add_ellipsoid("DogChest", (0.16, 0.20, 0.16), (0, 0.18, 0.02), mat=m_belly)
    bandana = add_ellipsoid("DogBandanaMesh", (0.16, 0.14, 0.11), (0, 0.28, 0.06), mat=m_bandana)
    parent_keep_local(torso, body)
    parent_keep_local(chest, body)
    parent_keep_local(bandana, body)

    # Head
    head = add_empty("Head", (0, 0.32, 0.18), body)
    cranium = add_ellipsoid("DogCranium", (0.16, 0.18, 0.16), (0, 0.05, 0.06), mat=m_fur)
    snout = add_sculpted_box("DogSnout", (0.14, 0.18, 0.11), (0, 0.22, 0.02), bevel=0.035, mat=m_belly)
    nose = add_ellipsoid("DogNoseMesh", (0.045, 0.038, 0.035), (0, 0.31, 0.05), mat=m_nose)
    parent_keep_local(cranium, head)
    parent_keep_local(snout, head)
    parent_keep_local(nose, head)
    add_empty("MouthSocket", (0, 0.28, -0.02), head)

    for side, sx in (("L", -0.14), ("R", 0.14)):
        ear = add_sculpted_box(f"Ear_{side}", (0.06, 0.12, 0.18), (sx, 0.02, 0.08), (0.15, sx * 2.2, 0), bevel=0.02, mat=m_ear)
        ew = add_ellipsoid(f"DogEyeW_{side}", (0.038, 0.025, 0.042), (sx * 0.55, 0.19, 0.10), mat=m_white)
        ep = add_ellipsoid(f"DogEyeP_{side}", (0.022, 0.02, 0.026), (sx * 0.55, 0.205, 0.10), mat=m_nose)
        parent_keep_local(ear, head)
        parent_keep_local(ew, head)
        parent_keep_local(ep, head)

    # Wagging tail
    tail = add_empty("Tail", (0, -0.32, 0.10), body)
    tail_mesh = add_capsule_limb("TailMesh", 0.045, 0.025, 0.26, (0, 0, 0), (-2.3, 0, 0), mat=m_fur)
    parent_keep_local(tail_mesh, tail)

    # 4 legs
    leg_pos = [
        ("LegFL", (-0.12, 0.20, 0.34)),
        ("LegFR", (0.12, 0.20, 0.34)),
        ("LegBL", (-0.12, -0.22, 0.34)),
        ("LegBR", (0.12, -0.22, 0.34)),
    ]
    for lname, pos in leg_pos:
        lp = add_empty(lname, pos, root)
        lm = add_capsule_limb(lname + "_Mesh", 0.055, 0.04, 0.30, (0, 0, 0), mat=m_fur)
        paw = add_ellipsoid(lname + "_Paw", (0.055, 0.075, 0.04), (0, 0.02, -0.31), mat=m_belly)
        parent_keep_local(lm, lp)
        parent_keep_local(paw, lp)

    ground_root(root)
    export_glb("dog.glb")


# ---------------------------------------------------------------------------
# 3. MUTANT RAT (Level 1 & 2 Sewer Pest)
# ---------------------------------------------------------------------------
def build_mutant_rat():
    clear_scene()
    root = add_empty("RatRoot")

    m_fur = make_mat("RatFur", (0.34, 0.31, 0.38), roughness=0.7)
    m_ridge = make_mat("RatMutant", (0.42, 0.72, 0.24), roughness=0.4, emission=(0.25, 0.65, 0.12), emission_strength=0.6)
    m_pink = make_mat("RatPink", (0.76, 0.44, 0.48), roughness=0.55)
    m_eye = make_mat("RatEye", (1.0, 0.85, 0.1), roughness=0.2, emission=(1.0, 0.82, 0.08), emission_strength=2.2)

    body = add_empty("Body", (0, 0, 0.24), root)
    hunch = add_ellipsoid("RatBody", (0.22, 0.36, 0.20), (0, 0, 0.04), mat=m_fur)
    parent_keep_local(hunch, body)
    # Glowing mutant spine bumps
    for idx, yoff in enumerate((-0.14, 0.0, 0.14)):
        bump = add_ellipsoid(f"MutantBump_{idx}", (0.06, 0.08, 0.07), (0, yoff, 0.22), mat=m_ridge)
        parent_keep_local(bump, body)

    head = add_empty("Head", (0, 0.32, 0.04), body)
    snout = add_cylinder("RatSnout", 0.04, 0.16, 0.34, (0, 0.14, -0.01), (-1.45, 0, 0), mat=m_fur)
    nose = add_ellipsoid("RatNose", (0.045, 0.045, 0.04), (0, 0.32, -0.02), mat=m_pink)
    parent_keep_local(snout, head)
    parent_keep_local(nose, head)
    for side, sx in (("L", -0.12), ("R", 0.12)):
        ear = add_ellipsoid(f"RatEar_{side}", (0.09, 0.04, 0.10), (sx, 0.02, 0.12), (0, sx * 1.5, 0), mat=m_pink)
        eye = add_ellipsoid(f"RatEye_{side}", (0.04, 0.04, 0.04), (sx * 0.65, 0.14, 0.06), mat=m_eye)
        parent_keep_local(ear, head)
        parent_keep_local(eye, head)

    tail = add_empty("Tail", (0, -0.34, -0.02), body)
    tail_m = add_capsule_limb("RatTailMesh", 0.045, 0.015, 0.55, (0, 0, 0), (1.5, 0, 0), mat=m_pink)
    parent_keep_local(tail_m, tail)

    for side, sx in (("L", -0.17), ("R", 0.17)):
        leg = add_empty(f"Leg{side}", (sx, 0.05, 0.18), root)
        lm = add_capsule_limb(f"RatLeg_{side}", 0.06, 0.04, 0.18, (0, 0, 0), mat=m_fur)
        parent_keep_local(lm, leg)

    ground_root(root)
    export_glb("mutant_rat.glb")


# ---------------------------------------------------------------------------
# 4. ZOMBIE CHEF & 5. ZOMBIE MAILMAN (Shared stylized zombie builder)
# ---------------------------------------------------------------------------
def build_zombie(variant):
    clear_scene()
    root = add_empty(f"Zombie_{variant}_Root")

    m_skin = make_mat("ZombieSkin", (0.50, 0.68, 0.44), roughness=0.6)
    m_eye = make_mat("ZombieEye", (0.98, 0.90, 0.18), roughness=0.2, emission=(0.98, 0.85, 0.15), emission_strength=2.0)
    m_dark = make_mat("ZombieDark", (0.14, 0.15, 0.18), roughness=0.7)

    if variant == "chef":
        m_coat = make_mat("ChefCoat", (0.90, 0.88, 0.82), roughness=0.6)
        m_accent = make_mat("ChefApron", (0.72, 0.18, 0.18), roughness=0.65)
        m_hat = make_mat("ChefToque", (0.95, 0.94, 0.90), roughness=0.55)
    else:
        m_coat = make_mat("MailCoat", (0.18, 0.34, 0.58), roughness=0.55)
        m_accent = make_mat("MailBag", (0.54, 0.30, 0.14), roughness=0.5)
        m_hat = make_mat("MailCap", (0.14, 0.24, 0.44), roughness=0.5)

    torso = add_empty("Torso", (0, 0, 0.82), root)
    chest = add_sculpted_box("ZChest", (0.52, 0.34, 0.56), (0, 0.04, 0.28), (0.14, 0, 0), bevel=0.07, taper_top=1.25, mat=m_coat)
    parent_keep_local(chest, torso)

    if variant == "chef":
        apron = add_sculpted_box("Apron", (0.44, 0.08, 0.52), (0, 0.20, 0.16), bevel=0.02, mat=m_accent)
        parent_keep_local(apron, torso)
    else:
        bag = add_sculpted_box("MailSatchel", (0.16, 0.30, 0.26), (0.30, 0.0, 0.06), bevel=0.04, mat=m_accent)
        stripe = add_sculpted_box("MailStripe", (0.48, 0.36, 0.08), (0, 0.04, 0.22), bevel=0.01, mat=m_eye)
        parent_keep_local(bag, torso)
        parent_keep_local(stripe, torso)

    head = add_empty("Head", (0, 0.08, 0.58), torso)
    skull = add_ellipsoid("ZSkull", (0.20, 0.21, 0.22), (0, 0.02, 0.18), mat=m_skin)
    jaw = add_sculpted_box("ZJaw", (0.22, 0.22, 0.13), (0, 0.06, 0.06), bevel=0.03, mat=m_skin)
    parent_keep_local(skull, head)
    parent_keep_local(jaw, head)

    for side, sx in (("L", -0.075), ("R", 0.075)):
        eye = add_ellipsoid(f"ZEye_{side}", (0.042, 0.03, 0.042), (sx, 0.195, 0.21), mat=m_eye)
        parent_keep_local(eye, head)

    if variant == "chef":
        # Tall iconic chef toque hat!
        band = add_cylinder("ToqueBand", 0.20, 0.19, 0.16, (0, 0.0, 0.40), mat=m_hat)
        puff = add_ellipsoid("ToquePuff", (0.26, 0.26, 0.20), (0, 0.0, 0.58), mat=m_hat)
        parent_keep_local(band, head)
        parent_keep_local(puff, head)
    else:
        # Tilted Parisian mailman kepi cap
        kepi = add_cylinder("KepiTop", 0.20, 0.22, 0.15, (0, 0.0, 0.39), (0.08, 0.14, 0), mat=m_hat)
        visor = add_sculpted_box("KepiVisor", (0.24, 0.16, 0.03), (0, 0.20, 0.33), (0.18, 0.10, 0), bevel=0.01, mat=m_dark)
        parent_keep_local(kepi, head)
        parent_keep_local(visor, head)

    # Zombie outstretched arms
    for side, sx in (("L", -0.36), ("R", 0.36)):
        arm = add_empty(f"Arm{side}", (sx, 0.04, 0.48), torso)
        # Arms reach forward slightly by default in zombie pose
        sleeve = add_capsule_limb(f"ZArm_{side}", 0.09, 0.07, 0.46, (0, 0, 0), (1.15, 0, 0), mat=m_coat)
        hand = add_ellipsoid(f"ZHand_{side}", (0.08, 0.08, 0.08), (0, 0.44, -0.20), mat=m_skin)
        parent_keep_local(sleeve, arm)
        parent_keep_local(hand, arm)

    for side, sx in (("L", -0.15), ("R", 0.15)):
        leg = add_empty(f"Leg{side}", (sx, 0, 0.82), root)
        lm = add_capsule_limb(f"ZLeg_{side}", 0.11, 0.08, 0.72, (0, 0, 0), mat=m_dark)
        foot = add_sculpted_box(f"ZFoot_{side}", (0.15, 0.25, 0.12), (0, 0.05, -0.76), bevel=0.03, mat=m_dark)
        parent_keep_local(lm, leg)
        parent_keep_local(foot, leg)

    ground_root(root)
    export_glb(f"zombie_{variant}.glb")


# ---------------------------------------------------------------------------
# 6. DOCTOR (Objective NPC at Survivor Camp)
# ---------------------------------------------------------------------------
def build_doctor():
    clear_scene()
    root = add_empty("DoctorRoot")

    m_coat = make_mat("DocCoat", (0.95, 0.96, 0.98), roughness=0.45)
    m_shirt = make_mat("DocShirt", (0.14, 0.56, 0.62), roughness=0.55)
    m_skin = make_mat("DocSkin", (0.88, 0.68, 0.54), roughness=0.5)
    m_hair = make_mat("DocHair", (0.78, 0.80, 0.84), roughness=0.55)
    m_cross = make_mat("DocCross", (0.88, 0.16, 0.18), roughness=0.4, emission=(0.75, 0.1, 0.12), emission_strength=0.4)
    m_pants = make_mat("DocPants", (0.18, 0.22, 0.28), roughness=0.65)
    m_glass = make_mat("DocGlasses", (0.12, 0.15, 0.20), roughness=0.2, metallic=0.6)

    torso = add_empty("Torso", (0, 0, 0.85), root)
    coat = add_sculpted_box("DocBody", (0.48, 0.30, 0.64), (0, 0, 0.26), bevel=0.06, taper_top=1.18, mat=m_coat)
    shirt = add_sculpted_box("DocShirtMesh", (0.20, 0.31, 0.44), (0, 0.02, 0.32), bevel=0.02, mat=m_shirt)
    badge = add_sculpted_box("DocBadge", (0.10, 0.04, 0.10), (-0.14, 0.16, 0.38), bevel=0.01, mat=m_cross)
    parent_keep_local(coat, torso)
    parent_keep_local(shirt, torso)
    parent_keep_local(badge, torso)

    head = add_empty("Head", (0, 0, 0.60), torso)
    skull = add_ellipsoid("DocSkull", (0.19, 0.20, 0.22), (0, 0, 0.19), mat=m_skin)
    hair = add_ellipsoid("DocHairMesh", (0.21, 0.22, 0.14), (0, -0.02, 0.30), mat=m_hair)
    parent_keep_local(skull, head)
    parent_keep_local(hair, head)
    for side, sx in (("L", -0.075), ("R", 0.075)):
        rim = add_cylinder(f"Glass_{side}", 0.055, 0.055, 0.02, (sx, 0.19, 0.20), (1.57, 0, 0), mat=m_glass)
        parent_keep_local(rim, head)

    for side, sx in (("L", -0.34), ("R", 0.34)):
        arm = add_empty(f"Arm{side}", (sx, 0, 0.48), torso)
        rot = (0, 0, 0) if side == "L" else (0, -2.4, 0)
        sleeve = add_capsule_limb(f"DocArm_{side}", 0.085, 0.068, 0.44, (0, 0, 0), rot, mat=m_coat)
        parent_keep_local(sleeve, arm)

    for side, sx in (("L", -0.14), ("R", 0.14)):
        leg = add_empty(f"Leg{side}", (sx, 0, 0.85), root)
        lm = add_capsule_limb(f"DocLeg_{side}", 0.10, 0.075, 0.78, (0, 0, 0), mat=m_pants)
        parent_keep_local(lm, leg)

    ground_root(root)
    export_glb("doctor.glb")


# ---------------------------------------------------------------------------
# 7. PROPS PACK (Croissant, FlourPack, StaleBaguette, CafeTable, Barricade, Crate, Lantern)
# ---------------------------------------------------------------------------
def build_props():
    clear_scene()

    m_croissant = make_mat("CroissantGold", (0.94, 0.64, 0.20), roughness=0.38, emission=(0.55, 0.32, 0.05), emission_strength=0.25)
    m_flour = make_mat("FlourLinen", (0.95, 0.93, 0.86), roughness=0.75)
    m_red = make_mat("FlourRibbon", (0.86, 0.18, 0.18), roughness=0.5)
    m_baguette = make_mat("BaguetteCrust", (0.82, 0.54, 0.20), roughness=0.55)
    m_baguette_score = make_mat("BaguetteScore", (0.96, 0.82, 0.52), roughness=0.6)
    m_wood = make_mat("PropWood", (0.44, 0.27, 0.14), roughness=0.72)
    m_iron = make_mat("PropIron", (0.16, 0.18, 0.21), roughness=0.4, metallic=0.75)
    m_marble = make_mat("CafeMarble", (0.92, 0.89, 0.82), roughness=0.3)
    m_lantern = make_mat("LanternGlow", (1.0, 0.78, 0.35), roughness=0.2, emission=(1.0, 0.72, 0.25), emission_strength=2.5)
    m_sandbag = make_mat("Sandbag", (0.66, 0.58, 0.44), roughness=0.85)

    # 1) Croissant (curved multi-segment golden crescent)
    croissant = add_empty("Croissant", (0, 0, 0))
    for i, (ang, r_scale) in enumerate(((-0.85, 0.55), (-0.42, 0.85), (0.0, 1.0), (0.42, 0.85), (0.85, 0.55))):
        cx = math.sin(ang) * 0.28
        cy = math.cos(ang) * 0.16 - 0.10
        seg = add_ellipsoid(
            f"CroissantSeg_{i}",
            (0.11 * r_scale, 0.095 * r_scale, 0.095 * r_scale),
            (cx, cy, 0.10),
            (0, 0, -ang),
            mat=m_croissant,
        )
        parent_keep_local(seg, croissant)

    # 2) FlourPack (tied linen flour sack)
    flour = add_empty("FlourPack", (2, 0, 0))
    sack = add_ellipsoid("FlourSack", (0.20, 0.18, 0.24), (0, 0, 0.22), mat=m_flour)
    tie = add_cylinder("FlourTie", 0.09, 0.09, 0.06, (0, 0, 0.43), mat=m_red)
    top = add_cylinder("FlourTop", 0.14, 0.07, 0.10, (0, 0, 0.49), mat=m_flour)
    parent_keep_local(sack, flour)
    parent_keep_local(tie, flour)
    parent_keep_local(top, flour)

    # 3) StaleBaguette (long rock-hard crusty Parisian baguette, handle at z=0, blade along +Z)
    baguette = add_empty("StaleBaguette", (4, 0, 0))
    loaf = add_ellipsoid("BaguetteLoaf", (0.075, 0.068, 0.58), (0, 0, 0.52), mat=m_baguette)
    parent_keep_local(loaf, baguette)
    for idx, zoff in enumerate((0.26, 0.44, 0.62, 0.80)):
        sc = add_sculpted_box(f"Score_{idx}", (0.11, 0.03, 0.08), (0, 0.058, zoff), (0, 0.45, 0), bevel=0.008, mat=m_baguette_score)
        parent_keep_local(sc, baguette)

    # 4) CafeTable (classic Parisian round bistro table)
    table = add_empty("CafeTable", (6, 0, 0))
    top_t = add_cylinder("TableTop", 0.62, 0.62, 0.07, (0, 0, 0.78), mat=m_marble)
    rim_t = add_cylinder("TableRim", 0.64, 0.64, 0.05, (0, 0, 0.76), mat=m_iron)
    pole = add_cylinder("TablePole", 0.05, 0.06, 0.74, (0, 0, 0.38), mat=m_iron)
    base = add_cylinder("TableBase", 0.22, 0.34, 0.06, (0, 0, 0.03), mat=m_iron)
    for part in (top_t, rim_t, pole, base):
        parent_keep_local(part, table)

    # 5) Crate (wooden supply crate)
    crate = add_empty("Crate", (8, 0, 0))
    cbox = add_sculpted_box("CrateBox", (0.85, 0.85, 0.85), (0, 0, 0.425), bevel=0.05, mat=m_wood)
    band1 = add_sculpted_box("CrateBand1", (0.90, 0.90, 0.10), (0, 0, 0.16), bevel=0.01, mat=m_iron)
    band2 = add_sculpted_box("CrateBand2", (0.90, 0.90, 0.10), (0, 0, 0.68), bevel=0.01, mat=m_iron)
    for part in (cbox, band1, band2):
        parent_keep_local(part, crate)

    # 6) Barricade (sandbags + wooden planks for survivor camp)
    barricade = add_empty("Barricade", (10, 0, 0))
    for i, sx in enumerate((-0.7, 0.0, 0.7)):
        sb1 = add_ellipsoid(f"SandbagBot_{i}", (0.38, 0.26, 0.18), (sx, 0, 0.18), mat=m_sandbag)
        sb2 = add_ellipsoid(f"SandbagTop_{i}", (0.34, 0.24, 0.16), (sx * 0.85, 0.02, 0.46), mat=m_sandbag)
        parent_keep_local(sb1, barricade)
        parent_keep_local(sb2, barricade)
    plank1 = add_sculpted_box("BarricadePlank1", (2.1, 0.10, 0.22), (0, 0.18, 0.82), (0, 0.06, 0), bevel=0.02, mat=m_wood)
    plank2 = add_sculpted_box("BarricadePlank2", (2.0, 0.10, 0.20), (0, 0.18, 1.14), (0, -0.05, 0), bevel=0.02, mat=m_wood)
    postL = add_sculpted_box("BarricadePostL", (0.14, 0.14, 1.35), (-0.85, 0.10, 0.675), bevel=0.02, mat=m_wood)
    postR = add_sculpted_box("BarricadePostR", (0.14, 0.14, 1.35), (0.85, 0.10, 0.675), bevel=0.02, mat=m_wood)
    for part in (plank1, plank2, postL, postR):
        parent_keep_local(part, barricade)

    # 7) SewerLamp (wall lantern)
    lamp = add_empty("SewerLamp", (13, 0, 0))
    bracket = add_sculpted_box("LampBracket", (0.10, 0.45, 0.10), (0, 0.20, 0.36), bevel=0.015, mat=m_iron)
    cage = add_cylinder("LampBulb", 0.14, 0.11, 0.30, (0, 0.38, 0.18), mat=m_lantern)
    cap = add_cylinder("LampCap", 0.04, 0.19, 0.10, (0, 0.38, 0.36), mat=m_iron)
    for part in (bracket, cage, cap):
        parent_keep_local(part, lamp)

    export_glb("props.glb")


if __name__ == "__main__":
    build_courier()
    build_dog()
    build_mutant_rat()
    build_zombie("chef")
    build_zombie("mailman")
    build_doctor()
    build_props()
    print("All models generated successfully!")
