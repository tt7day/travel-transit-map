import sys
from pathlib import Path
import base64
import json
from PIL import Image, ImageDraw, ImageEnhance, ImageOps
from shapely.geometry import shape, box

root = Path(sys.argv[1])
west, south, east, north = 103, 28, 128, 44
bounds = box(west, south, east, north)
size = (1600, 1290)
def point(coord):
    return ((coord[0]-west)/(east-west)*size[0], (north-coord[1])/(north-south)*size[1])

Image.MAX_IMAGE_PIXELS = None
global_map = Image.open(root/'nasa.jpg')
w, h = global_map.size
crop = global_map.crop(((west+180)/360*w,(90-north)/180*h,(east+180)/360*w,(90-south)/180*h))
crop = crop.resize(size, Image.Resampling.LANCZOS)
land_mask = Image.new('L',size)
mask = ImageDraw.Draw(land_mask)
countries = json.loads((root/'countries.json').read_text())['features']
def polygons(geometry):
    if geometry.geom_type == 'Polygon' and not geometry.is_empty:
        yield geometry
    elif hasattr(geometry, 'geoms'):
        for part in geometry.geoms:
            yield from polygons(part)

for country in countries:
    geometry = shape(country['geometry'])
    if not geometry.is_valid:
        geometry = geometry.buffer(0)
    for land in polygons(geometry.intersection(bounds)):
        mask.polygon([point(p) for p in land.exterior.coords],fill=255)
        for interior in land.interiors:
            mask.polygon([point(p) for p in interior.coords],fill=0)

shading = ImageEnhance.Contrast(ImageOps.grayscale(crop)).enhance(1.25)
terrain = ImageOps.colorize(shading, '#10292a', '#718671')
water = Image.new('RGB',size,'#0b242d')
terrain = Image.composite(terrain,water,land_mask)
terrain.save(root/'map.jpg', quality=83, optimize=True)

admin = json.loads((root/'provinces.json').read_text())['features']
admin_lines = []
def lines(geometry):
    if geometry.geom_type == 'LineString':
        yield geometry
    elif hasattr(geometry, 'geoms'):
        for sub in geometry.geoms:
            yield from lines(sub)
for province in admin:
    border = shape(province['geometry']).boundary.intersection(bounds)
    for line in lines(border.simplify(0.023)):
        if line.length >= .5:
            admin_lines.append([[round(x,3),round(y,3)] for x,y in line.coords])
(root/'basemap.json').write_text(json.dumps({
    'image':'data:image/jpeg;base64,'+base64.b64encode((root/'map.jpg').read_bytes()).decode(),
    'bounds':[west,south,east,north], 'borders':admin_lines
}, separators=(',', ':')))
