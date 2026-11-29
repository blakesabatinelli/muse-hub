package home.musehub

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.hardware.Camera
import android.util.Log
import android.view.Surface
import android.view.WindowManager
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One still photo from the tablet's camera, for an agent that asked to look
 * (docs/PROTOCOL.md, "The camera"). Nothing is kept: the picture goes back to
 * the caller as JPEG bytes and is gone. The Python core decides whether an
 * agent may look and puts the notice on screen; this only works the hardware.
 *
 * The old camera API on purpose: this tablet's camera is "legacy" level, and
 * all that is wanted is one frame.
 */
@Suppress("DEPRECATION")
class HubCamera(private val context: Context) {
    private val busy = AtomicBoolean(false)
    @Volatile private var problem = "none"

    /** Why the last shot failed: none, no_camera, no_permission, busy, failed. */
    fun problem(): String = problem

    /** Blocks for a second or two. Never call it on the main thread. Empty when it failed. */
    fun shot(facing: String): ByteArray {
        if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            problem = "no_permission"
            HubBus.askForCamera?.invoke()
            return ByteArray(0)
        }
        if (!busy.compareAndSet(false, true)) {
            problem = "busy"
            return ByteArray(0)
        }
        var camera: Camera? = null
        var texture: SurfaceTexture? = null
        try {
            val wanted = if (facing == "back") Camera.CameraInfo.CAMERA_FACING_BACK else Camera.CameraInfo.CAMERA_FACING_FRONT
            val info = Camera.CameraInfo()
            var index = -1
            for (i in 0 until Camera.getNumberOfCameras()) {
                Camera.getCameraInfo(i, info)
                if (info.facing == wanted) {
                    index = i
                    break
                }
            }
            if (index < 0) {
                problem = "no_camera"
                return ByteArray(0)
            }
            camera = Camera.open(index)
            val settings = camera.parameters
            // The smallest picture that is still at least LONG_SIDE wide, or the largest there is.
            val sizes = settings.supportedPictureSizes.sortedBy { it.width * it.height }
            val size = sizes.firstOrNull { maxOf(it.width, it.height) >= LONG_SIDE } ?: sizes.last()
            settings.setPictureSize(size.width, size.height)
            settings.jpegQuality = 90
            camera.parameters = settings
            texture = SurfaceTexture(10)
            camera.setPreviewTexture(texture)
            camera.startPreview()
            Thread.sleep(SETTLE_MS)                 // let exposure and white balance settle; the first frames are dark
            val done = CountDownLatch(1)
            var jpeg: ByteArray? = null
            camera.takePicture(null, null, Camera.PictureCallback { data, _ ->
                jpeg = data
                done.countDown()
            })
            if (!done.await(8, TimeUnit.SECONDS) || jpeg == null) {
                problem = "failed"
                return ByteArray(0)
            }
            val out = shrink(jpeg!!, turn(info))
            Log.i(TAG, "photo taken: $facing camera, ${out.size} bytes")
            problem = if (out.isEmpty()) "failed" else "none"
            return out
        } catch (e: Exception) {
            Log.w(TAG, "the camera could not take a photo: ${e.javaClass.simpleName}")
            problem = "failed"
            return ByteArray(0)
        } finally {
            try { camera?.stopPreview() } catch (e: Exception) { }
            try { camera?.release() } catch (e: Exception) { }
            try { texture?.release() } catch (e: Exception) { }
            busy.set(false)
        }
    }

    /** How far to turn the sensor's picture so it is upright for the way the tablet is standing. */
    private fun turn(info: Camera.CameraInfo): Int {
        val display = (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay
        val screen = when (display.rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        val device = (360 - screen) % 360
        return if (info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT) (info.orientation - device + 360) % 360
        else (info.orientation + device) % 360
    }

    /**
     * Shrink the shot to a JPEG small enough to post inline. The link to Muse
     * carries a request body inline only up to 64 KiB; anything bigger goes
     * through the chunked upload, which Muse has refused every photo sent
     * that way, so the picture must fit in about 40 KiB once base64-encoded
     * into the request. Start at 1280 px / quality 80 (the old behaviour) and
     * step down until one fits; if none does, return the smallest attempt so
     * the photo is still as useful as it can be. Never changes the capture:
     * the picture is taken first, this only compresses it.
     */
    private fun shrink(jpeg: ByteArray, degrees: Int): ByteArray {
        val full = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size) ?: return ByteArray(0)
        try {
            var smallest = ByteArray(0)
            for ((longSide, quality) in SHRINK_STEPS) {
                val out = compress(full, longSide, degrees, quality)
                if (out.isEmpty()) continue
                if (smallest.isEmpty() || out.size < smallest.size) smallest = out
                if (out.size <= TARGET_BYTES) return out
            }
            return if (smallest.isNotEmpty() && smallest.size <= MAX_BYTES) smallest else ByteArray(0)
        } finally {
            full.recycle()
        }
    }

    /** One JPEG pass from the decoded shot, scaled to [longSide] and rotated upright. */
    private fun compress(full: Bitmap, longSide: Int, degrees: Int, quality: Int): ByteArray {
        val scale = minOf(1f, longSide.toFloat() / maxOf(full.width, full.height))
        val matrix = Matrix()
        matrix.postScale(scale, scale)
        if (degrees != 0) matrix.postRotate(degrees.toFloat())
        val upright = Bitmap.createBitmap(full, 0, 0, full.width, full.height, matrix, true)
        val out = ByteArrayOutputStream()
        try {
            upright.compress(Bitmap.CompressFormat.JPEG, quality, out)
        } finally {
            if (upright !== full) upright.recycle()
        }
        return out.toByteArray()
    }

    companion object {
        private const val TAG = "HubCamera"
        private const val LONG_SIDE = 1280
        private const val SETTLE_MS = 700L
        private const val MAX_BYTES = 2 * 1024 * 1024
        // Target size for a photo: small enough that the base64 request body stays
        // under the link's 64 KiB inline limit (see shrink). Long side in pixels
        // and JPEG quality, best first, down to the smallest useful photo.
        private const val TARGET_BYTES = 40 * 1024
        private val SHRINK_STEPS = listOf(1280 to 80, 800 to 70, 640 to 65, 480 to 60, 320 to 50)
    }
}
