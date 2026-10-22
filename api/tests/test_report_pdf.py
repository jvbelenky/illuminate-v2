import io
import re
import pytest
from api.v1.session_schemas import ReportRequest
from api.report.context import build_report_context, Versions
from api.report.plots import attach_plots
from api.report import render

pypdf = pytest.importorskip("pypdf")
API = "/api/v1"


def _ctx(room, **meta):
    req = ReportRequest(meta={"title": "Lab 3 GUV design", "client": "Acme Clinics", "prepared_by": "V. Belenky", **meta},
                        pathogens=["Human coronavirus", "Influenza virus"])
    ctx = build_report_context(room, req, images={}, versions=Versions("0.5.0", "0.7.3"))
    attach_plots(ctx, room)
    return ctx


def test_html_has_every_section_and_no_none(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room))
    for heading in ("Summary", "Room and installation", "Photobiological safety",
                    "Pathogen reduction in air", "Custom calculation zones", "Appendix"):
        assert heading in html
    body = html.split("</style>", 1)[-1]
    assert "None" not in body and ">nan<" not in body.lower()
    assert "Acme Clinics" in html and "V. Belenky" in html
    assert "Dim to" in html or "Compliant" in html
    assert "@page" in html and "size: A4" in html


def test_pdf_renders_with_expected_pages_and_text(report_session):
    _, _, room = report_session
    try:
        pdf = render.render_pdf(_ctx(room))
    except render.WeasyPrintUnavailable as e:
        pytest.skip(str(e))
    assert pdf[:5] == b"%PDF-"
    reader = pypdf.PdfReader(io.BytesIO(pdf))
    assert 6 <= len(reader.pages) <= 14
    text = "\n".join(p.extract_text() or "" for p in reader.pages)
    assert "Lab 3 GUV design" in text and "eACH" in text and "Human coronavirus" in text
    assert re.search(r"page \d+ of \d+", text)


def test_missing_image_renders_placeholder(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room))
    assert "No 3D view was captured" in html


def test_sections_drop_when_empty():
    # Standard zones only, no custom zones, no 222 nm lamp → no custom section, no ozone.
    # Built directly in guv_calcs: a 254 nm lamp with photometry needs the preset's IES
    # but not its spectrum, which from_keyword skips when a conflicting wavelength is given.
    from guv_calcs import Room, Lamp
    room = Room(x=4.0, y=6.0, z=2.7, units="meters", enable_reflectance=False)
    room.add_lamp(Lamp.from_keyword("ushio_b1", lamp_id="L", x=2.0, y=3.0, z=2.7, aimx=2.0, aimy=3.0, aimz=0.0,
                                    wavelength=254, guv_type="LPHG"))
    room.add_standard_zones()
    for zid in ("SkinLimits", "EyeLimits"):
        room.zone(zid).set_num_points(4, 4)
    room.calculate()
    req = ReportRequest(meta={"title": "T"}, options={"include_lamp_appendix": False, "include_methodology": False},
                        pathogens=["Human coronavirus"])
    ctx = build_report_context(room, req, images={}, versions=Versions("t", "t"))
    attach_plots(ctx, room)
    html = render.render_html(ctx)
    assert "Custom calculation zones" not in html and "ozone-box muted" in html
    assert "Lamp photometrics" not in html and "Methodology" not in html
    assert "254 nm" in html


EVIL_TITLE = 'x"; } @import url("http://127.0.0.1:1/x"); @page { margin: 0; /*'


def test_title_never_reaches_the_stylesheet(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room, title=EVIL_TITLE))
    style = html.split("<style>", 1)[1].split("</style>", 1)[0]
    assert "@import" not in style and "127.0.0.1" not in style
    # the title is still shown, HTML-escaped, in the body
    assert "&#34;; } @import" in html or "&quot;; } @import" in html


def test_url_fetcher_only_serves_bundled_files_and_data_uris():
    with pytest.raises(ValueError):
        render.restricted_url_fetcher("http://example.com/x.png")
    with pytest.raises(ValueError):
        render.restricted_url_fetcher("file:///etc/passwd")
    ok = render.restricted_url_fetcher((render.TEMPLATES / "fonts" / "LICENSE.txt").as_uri())
    assert ok["mime_type"] == "text/plain" and ok["file_obj"].read(5)
    ok["file_obj"].close()
    data = render.restricted_url_fetcher("data:text/plain;base64,aGk=")
    # WeasyPrint's default fetcher returns a dict (older) or a file-like URLFetcherResponse (69+)
    assert (data["string"] if isinstance(data, dict) else data.read()) == b"hi"


def test_stylesheet_is_not_html_escaped(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room))
    style = html.split("<style>", 1)[1].split("</style>", 1)[0]
    assert 'font-family: "Report Sans"' in style
    assert "&#34;" not in style and "&quot;" not in style


def _reflectance_room(enabled: bool):
    from guv_calcs import Room, Lamp
    room = Room(x=4.0, y=6.0, z=2.7, units="meters", enable_reflectance=enabled,
                reflectance_max_num_passes=2, reflectance_threshold=0.1)
    room.add_lamp(Lamp.from_keyword("ushio_b1", lamp_id="L", x=2.0, y=3.0, z=2.7, aimx=2.0, aimy=3.0, aimz=0.0))
    room.set_reflectance(0.078)
    room.add_standard_zones()
    for zid in ("SkinLimits", "EyeLimits"):
        room.zone(zid).set_num_points(3, 3)
    room.calculate()
    return room


def test_reflectance_table_hidden_when_reflections_are_off():
    room = _reflectance_room(False)
    req = ReportRequest(meta={"title": "T"}, pathogens=["Human coronavirus"])
    ctx = build_report_context(room, req, images={}, versions=Versions("t", "t"))
    html = render.render_html(ctx)
    assert "Surface reflectance" not in html
    assert "Reflections are not included" in html


def test_reflectance_values_print_at_full_precision():
    room = _reflectance_room(True)
    req = ReportRequest(meta={"title": "T"}, pathogens=["Human coronavirus"])
    ctx = build_report_context(room, req, images={}, versions=Versions("t", "t"))
    html = render.render_html(ctx)
    assert "Surface reflectance" in html
    assert "7.8 %" in html and ">8 %<" not in html


OZONE_LABELS = ("Estimated air changes from ventilation", "Estimated ozone decay constant", "Estimated increase of ozone from UV")


def test_room_block_has_no_shape_or_air_changes_rows(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room))
    room_block = html.split("Room and installation", 1)[1].split("Luminaires", 1)[0]
    assert "<th>Shape</th>" not in room_block and "<th>Air changes</th>" not in room_block


def test_ozone_box_with_222nm_sources(report_session):
    _, _, room = report_session
    ctx = _ctx(room)
    assert ctx.safety.has_222nm is True
    html = render.render_html(ctx)
    for label in OZONE_LABELS:
        assert label in html
    assert "ozone-box muted" not in html
    assert f"{ctx.safety.ozone_ppb:.2f} ppb" in html


def test_ozone_box_greyed_out_without_222nm_sources():
    from guv_calcs import Room, Lamp
    room = Room(x=4.0, y=6.0, z=2.7, units="meters", enable_reflectance=False)
    room.add_lamp(Lamp.from_keyword("ushio_b1", lamp_id="L", x=2.0, y=3.0, z=2.7, aimx=2.0, aimy=3.0, aimz=0.0,
                                    wavelength=254, guv_type="LPHG"))
    room.add_standard_zones()
    for zid in ("SkinLimits", "EyeLimits"):
        room.zone(zid).set_num_points(3, 3)
    room.calculate()
    req = ReportRequest(meta={"title": "T"}, pathogens=["Human coronavirus"])
    ctx = build_report_context(room, req, images={}, versions=Versions("t", "t"))
    assert ctx.safety.has_222nm is False and ctx.safety.ozone_ppb is None
    html = render.render_html(ctx)
    assert "ozone-box muted" in html
    for label in OZONE_LABELS:
        assert label in html
    assert "No 222 nm sources" in html


def test_pathogen_page_has_survival_curves_and_no_isosurface_view(report_session):
    _, _, room = report_session
    ctx = _ctx(room)
    html = render.render_html(ctx)
    section = html.split("Pathogen reduction in air", 1)[1].split("Appendix", 1)[0]
    assert "isosurface" not in section.lower() and "<img" not in section.split("Custom calculation zones")[0]
    assert ctx.survival_svg and ctx.survival_svg[:200] in section
    assert "eACH" in section and "CADR" in section


def test_plan_view_is_the_drawn_schematic(report_session):
    _, _, room = report_session
    ctx = _ctx(room)
    html = render.render_html(ctx)
    room_section = html.split("Room and installation", 1)[1].split("Photobiological safety", 1)[0]
    assert ctx.plan_svg[:200] in room_section
    assert 'alt="Plan view"' not in room_section


def test_lamp_appendix_puts_the_spectrum_beside_the_distribution(report_session):
    _, _, room = report_session
    html = render.render_html(_ctx(room))
    appendix = html.split("A1 Lamp photometrics", 1)[1]
    assert '<div class="lamp-plots">' in appendix


def test_img_data_url_carries_the_image_type(report_session):
    import base64
    import io
    from PIL import Image
    _, _, room = report_session
    png, jpg = io.BytesIO(), io.BytesIO()
    Image.new("RGB", (2, 2), (1, 2, 3)).save(png, format="PNG")
    Image.new("RGB", (2, 2), (1, 2, 3)).save(jpg, format="JPEG")
    ctx = _ctx(room)
    ctx.images.update({"cover": jpg.getvalue(), "volume:breath": png.getvalue()})
    html = render.render_html(ctx)
    assert "data:image/jpeg;base64," + base64.b64encode(jpg.getvalue()).decode() in html
    assert "data:image/png;base64," + base64.b64encode(png.getvalue()).decode() in html


def test_html_contains_241_section_only_with_inputs():
    from tests.test_report_context import _classroom_room
    room = _classroom_room()
    html = render.render_html(_ctx(room))
    assert "ASHRAE 241" in html and "62.1 minimum (assumed)" in html
    room.ashrae241 = None
    assert "62.1 minimum (assumed)" not in render.render_html(_ctx(room))
    assert "ASHRAE 241" not in render.render_html(_ctx(room))


def test_241_requirement_rows_and_fail_style():
    from tests.test_report_context import _classroom_room
    html = render.render_html(_ctx(_classroom_room()))
    for text in ("Vocalization factor", "Table 5-1", "cfm", "/ 100 m²", "Category"):
        assert text in html
    assert 'class="status fail"' in html


def test_241_incomplete_room_renders_without_none():
    from tests.test_report_context import _classroom_room
    room = _classroom_room()
    room.ashrae241.space_type = "Warehouses"
    room.ashrae241.occupants = None
    ctx = _ctx(room)
    assert ctx.ashrae241 is not None and ctx.ashrae241.airflow_status == "incomplete"
    html = render.render_html(ctx)
    assert "Incomplete" in html
    section = html.split("4b</span>ASHRAE 241", 1)[1].split("</section>", 1)[0]
    assert "None" not in section and "nan" not in section.lower()


def test_241_ecai_label_names_the_vocalization_factor():
    from tests.test_report_context import _classroom_room
    room = _classroom_room()
    row = lambda html: html.split("Equivalent clean airflow per person", 1)[1].split("</tr>", 1)[0]
    assert "Table 5-1</td>" in row(render.render_html(_ctx(room)))
    room.ashrae241.vocalization = True
    assert "Table 5-1 ×2</td>" in row(render.render_html(_ctx(room)))


def test_241_unevaluated_inputs_render_space_type_and_one_line():
    from tests.test_report_context import _classroom_room
    room = _classroom_room()
    room.ashrae241.space_type = "Moon base"
    html = render.render_html(_ctx(room))
    section = html.split("4b</span>ASHRAE 241", 1)[1].split("</section>", 1)[0]
    assert "Moon base" in section and "Inputs could not be evaluated" in section
    assert "Traceback" not in section and "Unknown" not in section and "None" not in section
    assert "ASHRAE 241: <b" in html  # summary line still shown
