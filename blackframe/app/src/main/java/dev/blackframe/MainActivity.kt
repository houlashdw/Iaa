package dev.blackframe

import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.content.FileProvider
import java.io.File

class MainActivity : Activity() {
    private lateinit var pick: Button
    private lateinit var nameView: TextView
    private lateinit var progress: ProgressBar
    private lateinit var status: TextView
    private lateinit var share: Button
    private lateinit var save: Button
    private var outFile: File? = null
    private var busy = false

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun button(text: String): Button = Button(this).apply {
        this.text = text
        isAllCaps = false
        setTextColor(Color.BLACK)
        textSize = 16f
        background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(6).toFloat() }
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52)).apply { topMargin = dp(12) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        val title = TextView(this).apply {
            text = "Чёрный кадр"; setTextColor(Color.WHITE); textSize = 28f
        }
        val sub = TextView(this).apply {
            text = "Аудио в MP4 с чёрным видео"; setTextColor(Color.GRAY); textSize = 14f
            setPadding(0, 0, 0, dp(24))
        }
        pick = button("Выбрать аудио")
        nameView = TextView(this).apply {
            setTextColor(Color.WHITE); textSize = 15f; setPadding(0, dp(20), 0, dp(8))
        }
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            visibility = View.INVISIBLE
        }
        status = TextView(this).apply {
            setTextColor(Color.LTGRAY); textSize = 14f; setPadding(0, dp(8), 0, dp(8))
        }
        share = button("Поделиться")
        save = button(if (Build.VERSION.SDK_INT >= 29) "Сохранить в Movies" else "Сохранить в файлы")
        share.visibility = View.GONE
        save.visibility = View.GONE
        for (v in listOf(title, sub, pick, nameView, progress, status, share, save)) root.addView(v)
        setContentView(root)

        pick.setOnClickListener {
            if (busy) return@setOnClickListener
            val i = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "audio/*"
            }
            startActivityForResult(i, 1)
        }
        share.setOnClickListener { doShare() }
        save.setOnClickListener { doSave() }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val uri = data?.data
        if (requestCode == 1 && resultCode == RESULT_OK && uri != null) start(uri)
    }

    private fun displayName(uri: Uri): String {
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) return it.getString(0) ?: "audio"
            }
        } catch (_: Throwable) {}
        return uri.lastPathSegment ?: "audio"
    }

    private fun start(uri: Uri) {
        val name = displayName(uri)
        val base = name.substringBeforeLast('.').replace(Regex("[^\\p{L}\\p{N}_-]"), "_").ifEmpty { "audio" }
        val out = File(cacheDir, "$base.mp4")
        outFile = null
        busy = true
        nameView.text = name
        progress.progress = 0
        progress.visibility = View.VISIBLE
        status.text = "Обработка…"
        share.visibility = View.GONE
        save.visibility = View.GONE
        pick.isEnabled = false
        Thread {
            var err: String? = null
            try {
                Converter(applicationContext, uri, out) { p ->
                    runOnUiThread {
                        progress.progress = (p * 1000).toInt()
                        status.text = "Обработка… ${(p * 100).toInt()}%"
                    }
                }.run()
            } catch (t: Throwable) {
                err = (t.message ?: t.javaClass.simpleName)
            }
            runOnUiThread {
                busy = false
                pick.isEnabled = true
                if (err == null) {
                    outFile = out
                    progress.progress = 1000
                    status.text = "Готово: ${out.name}"
                    share.visibility = View.VISIBLE
                    save.visibility = View.VISIBLE
                } else {
                    progress.visibility = View.INVISIBLE
                    status.text = "Ошибка: $err"
                }
            }
        }.start()
    }

    private fun doShare() {
        val f = outFile ?: return
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", f)
            val i = Intent(Intent.ACTION_SEND).apply {
                type = "video/mp4"
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(i, "Поделиться"))
        } catch (t: Throwable) {
            status.text = "Ошибка: ${t.message}"
        }
    }

    private fun doSave() {
        val f = outFile ?: return
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                val cv = ContentValues().apply {
                    put(MediaStore.Video.Media.DISPLAY_NAME, f.name)
                    put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
                    put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES)
                    put(MediaStore.Video.Media.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, cv)
                    ?: throw IllegalStateException("MediaStore отказал")
                contentResolver.openOutputStream(uri)!!.use { o -> f.inputStream().use { it.copyTo(o) } }
                cv.clear()
                cv.put(MediaStore.Video.Media.IS_PENDING, 0)
                contentResolver.update(uri, cv, null, null)
                status.text = "Сохранено в Movies: ${f.name}"
            } else {
                val dir = getExternalFilesDir(Environment.DIRECTORY_MOVIES) ?: filesDir
                dir.mkdirs()
                val dst = File(dir, f.name)
                f.copyTo(dst, true)
                status.text = "Сохранено: ${dst.absolutePath}"
            }
        } catch (t: Throwable) {
            status.text = "Ошибка сохранения: ${t.message}"
        }
    }
}
